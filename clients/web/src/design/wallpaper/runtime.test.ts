import { describe, expect, it, vi } from "vitest";
import type { WallpaperRef } from "@momo/core/design/appearance";
import { THEMES, type Mode } from "@momo/core/design/themes";
import { WALLPAPER_SOLIDS, WALLPAPER_VARS, wallpaperTokensOf, wallpaperTreatment } from "@momo/core/design/wallpaper";
import { createWallpaperCrashGuard } from "./crashGuard";
import type { PhotoView } from "./store";
import {
  BAND_ATTRIBUTE,
  FRAME_ATTRIBUTE,
  LIVE_ATTRIBUTE,
  browserConfirmAnimatedFrame,
  createWallpaperRuntime,
  type WallpaperRuntimeDeps,
} from "./runtime";

// 문서에 올리는 일의 규칙을 가짜 문서·가짜 신호원으로 잰다 (AP-4 #4191). 진짜 브라우저에서 같은 규칙이 화면에
// 서는지는 캡처 스크립트의 단정이 잰다.

/** 팔레트 CSS가 칠하는 모양(`light-dark(색, 색)`)으로 첫 파티 테마의 변수를 낸다. */
function varsOf(theme: "dawnsky" | "graphite" | "noeul"): Record<string, string> {
  const pair = (light: string, dark: string) => `light-dark(${light.toLowerCase()}, ${dark.toLowerCase()})`;
  const l = THEMES[theme].light;
  const d = THEMES[theme].dark;
  const color = (role: keyof typeof l.color) => pair(l.color[role], d.color[role]);
  return {
    "--canvas-mid": pair(l.canvas[1], d.canvas[1]),
    "--ink": color("ink"),
    "--on-primary": color("on-primary"),
    "--on-signal": color("on-signal"),
    "--ink-muted": color("ink-muted"),
    "--signal-text": color("signal-text"),
    "--agent": color("agent"),
    "--ok": color("ok"),
    "--warn": color("warn"),
    "--danger": color("danger"),
    "--icon": color("icon"),
    "--signal": color("signal"),
    ...(l.band ? { "--band": pair(l.band.band, d.band?.band ?? l.band.band) } : {}),
  };
}

interface World {
  attrs: Map<string, string>;
  props: Map<string, string>;
  log: string[];
  layer: { style: { backgroundColor: string; backgroundImage: string } };
  appearance: { wallpaper?: WallpaperRef };
  photo: PhotoView;
  system: Mode;
  flags: { reduceTransparency: boolean; increaseContrast: boolean };
  cssVars: Record<string, string>;
  fire: { appearance(): void; photo(): void; system(): void; reduce(): void; contrast(): void; root(): void; wake(): void };
  deps: WallpaperRuntimeDeps;
  ensureLoaded: ReturnType<typeof vi.fn>;
  clearWallpaper: ReturnType<typeof vi.fn>;
  runtime: ReturnType<typeof createWallpaperRuntime>;
}

function world(theme: "dawnsky" | "graphite" | "noeul" = "dawnsky", wallpaper?: WallpaperRef): World {
  const attrs = new Map<string, string>();
  const props = new Map<string, string>();
  const log: string[] = [];
  const listeners = { appearance: new Set<() => void>(), photo: new Set<() => void>(), system: new Set<() => void>(), reduce: new Set<() => void>(), contrast: new Set<() => void>(), root: new Set<() => void>(), wake: new Set<() => void>() };
  const layerState = { backgroundColor: "", backgroundImage: "" };
  const layer = {
    style: {
      get backgroundColor() { return layerState.backgroundColor; },
      set backgroundColor(value: string) { layerState.backgroundColor = value; log.push(`layer color ${value}`); },
      get backgroundImage() { return layerState.backgroundImage; },
      set backgroundImage(value: string) { layerState.backgroundImage = value; log.push(`layer image ${value.slice(0, 20)}`); },
    },
  };
  const w = {
    attrs, props, log, layer,
    appearance: { wallpaper } as { wallpaper?: WallpaperRef },
    photo: { status: "none" } as PhotoView,
    system: "light" as Mode,
    flags: { reduceTransparency: false, increaseContrast: false },
    cssVars: varsOf(theme),
  } as World;
  const fireAll = (set: Set<() => void>) => () => { for (const l of [...set]) l(); };
  w.fire = { appearance: fireAll(listeners.appearance), photo: fireAll(listeners.photo), system: fireAll(listeners.system), reduce: fireAll(listeners.reduce), contrast: fireAll(listeners.contrast), root: fireAll(listeners.root), wake: fireAll(listeners.wake) };
  const sub = (set: Set<() => void>) => (listener: () => void) => { set.add(listener); return () => { set.delete(listener); }; };
  w.ensureLoaded = vi.fn();
  w.clearWallpaper = vi.fn(() => { delete w.appearance.wallpaper; w.fire.appearance(); });
  w.deps = {
    root: {
      getAttribute: (name) => attrs.get(name) ?? null,
      setAttribute: (name, value) => { attrs.set(name, value); log.push(`set ${name}`); },
      removeAttribute: (name) => { attrs.delete(name); log.push(`remove ${name}`); },
      style: {
        setProperty: (name, value) => { props.set(name, value); log.push(`prop ${name}`); },
        removeProperty: (name) => { props.delete(name); log.push(`unprop ${name}`); },
      },
    },
    readVar: (name) => w.cssVars[name] ?? "",
    appearance: { get: () => w.appearance, subscribe: sub(listeners.appearance) },
    clearWallpaper: w.clearWallpaper,
    photo: { get: () => w.photo, subscribe: sub(listeners.photo), ensureLoaded: w.ensureLoaded },
    systemScheme: { get: () => w.system, subscribe: sub(listeners.system) },
    reduceTransparency: { matches: () => w.flags.reduceTransparency, subscribe: sub(listeners.reduce) },
    increaseContrast: { matches: () => w.flags.increaseContrast, subscribe: sub(listeners.contrast) },
    observeRoot: sub(listeners.root),
    onWake: sub(listeners.wake),
  };
  w.runtime = createWallpaperRuntime(w.deps);
  return w;
}

const attach = (w: World) => w.runtime.attach(w.layer as unknown as HTMLElement);
const varCount = 2 * (1 + 9);

describe("단색을 깔 때", () => {
  it("그림을 먼저 칠하고 속성을 나중에 켠다 (요소가 보이는 첫 프레임에 이미 그림이 있다)", () => {
    const w = world("dawnsky", { kind: "solid", id: "slate" });
    attach(w);
    const paint = w.log.findIndex((line) => line.startsWith("layer color"));
    const live = w.log.indexOf(`set ${LIVE_ATTRIBUTE}`);
    expect(paint).toBeGreaterThanOrEqual(0);
    expect(live).toBeGreaterThan(paint);
    expect(w.layer.style.backgroundColor).toBe(WALLPAPER_SOLIDS.slate.hex);
    expect(w.layer.style.backgroundImage).toBe("none");
  });

  it("두 모드의 scrim과 보정색을 루트 변수로 꽂는다", () => {
    const w = world("dawnsky", { kind: "solid", id: "slate" });
    attach(w);
    const light = wallpaperTreatment(wallpaperTokensOf(THEMES.dawnsky.light), "light");
    expect(w.props.size).toBe(varCount);
    expect(w.props.get(WALLPAPER_VARS.scrim("light"))).toBe(light.scrim);
    expect(w.attrs.get(LIVE_ATTRIBUTE)).toBe("");
    expect(w.runtime.getPlan().decision.live).toBe(true);
  });

  it("입력이 같으면 DOM을 다시 쓰지 않는다 (서명이 같다): 루트 변경 신호가 여러 번 와도 쓰기는 한 번이다", () => {
    const w = world("dawnsky", { kind: "solid", id: "slate" });
    attach(w);
    const writes = w.log.length;
    w.fire.root();
    w.fire.root();
    w.fire.appearance();
    expect(w.log.length).toBe(writes);
  });
});

describe("깔리지 않을 때는 루트에 아무것도 남기지 않는다", () => {
  it("고른 것이 없다", () => {
    const w = world();
    attach(w);
    expect(w.attrs.size).toBe(0);
    expect(w.props.size).toBe(0);
    expect(w.layer.style.backgroundColor).toBe("");
    expect(w.runtime.getPlan().decision).toEqual({ live: false, reason: null });
  });

  it("고르면 켜지고 「기본으로」를 누르면 속성·변수·그림이 모두 걷힌다 (잔존 0)", () => {
    const w = world();
    attach(w);
    w.appearance.wallpaper = { kind: "preset", id: "bam" };
    w.fire.appearance();
    expect(w.attrs.has(LIVE_ATTRIBUTE)).toBe(true);
    expect(w.props.size).toBe(varCount);
    delete w.appearance.wallpaper;
    w.fire.appearance();
    expect(w.attrs.has(LIVE_ATTRIBUTE)).toBe(false);
    expect(w.props.size).toBe(0);
    expect(w.layer.style.backgroundColor).toBe("");
    expect(w.layer.style.backgroundImage).toBe("");
  });

  it("속성을 먼저 끄고 그림을 걷는다", () => {
    const w = world("dawnsky", { kind: "solid", id: "slate" });
    attach(w);
    w.log.length = 0;
    delete w.appearance.wallpaper;
    w.fire.appearance();
    expect(w.log.indexOf(`remove ${LIVE_ATTRIBUTE}`)).toBeLessThan(w.log.findIndex((line) => line.startsWith("layer color")));
  });

  it("시스템 접근성이 켜지면 선택은 남고 그림·변수가 걷히고 이유가 계획에 선다, 꺼지면 돌아온다", () => {
    const w = world("dawnsky", { kind: "preset", id: "bam" });
    attach(w);
    w.flags.reduceTransparency = true;
    w.fire.reduce();
    expect(w.appearance.wallpaper).toEqual({ kind: "preset", id: "bam" });
    expect(w.attrs.has(LIVE_ATTRIBUTE)).toBe(false);
    expect(w.props.size).toBe(0);
    expect(w.runtime.getPlan().decision).toEqual({ live: false, reason: "reduce-transparency" });
    w.flags.reduceTransparency = false;
    w.flags.increaseContrast = true;
    w.fire.reduce();
    w.fire.contrast();
    expect(w.runtime.getPlan().decision.reason).toBe("increase-contrast");
    w.flags.increaseContrast = false;
    w.fire.contrast();
    expect(w.attrs.has(LIVE_ATTRIBUTE)).toBe(true);
    expect(w.props.size).toBe(varCount);
  });

  it("떼면(로그아웃으로 셸이 사라지면) 루트에 속성·변수·그림이 하나도 남지 않고 계획도 비운다", () => {
    const w = world("dawnsky", { kind: "solid", id: "slate" });
    attach(w);
    const seen = vi.fn();
    w.runtime.subscribe(seen);
    w.runtime.detach();
    expect(w.attrs.size).toBe(0);
    expect(w.props.size).toBe(0);
    expect(w.layer.style.backgroundColor).toBe("");
    expect(w.runtime.getPlan().decision.live).toBe(false);
    expect(seen).toHaveBeenCalled();
    // 뗀 뒤의 신호는 아무 일도 하지 않는다.
    w.log.length = 0;
    w.fire.appearance();
    w.fire.system();
    expect(w.log).toEqual([]);
  });

  it("모르는 id는 「없음」으로 거두고 아무것도 깔지 않는다", () => {
    const w = world("dawnsky", { kind: "solid", id: "future-color" });
    attach(w);
    expect(w.clearWallpaper).toHaveBeenCalledTimes(1);
    expect(w.attrs.size).toBe(0);
    expect(w.props.size).toBe(0);
  });

  it("테마의 색을 못 읽으면(읽을 수 없는 모양) 깔지 않고 이유를 말한다", () => {
    const w = world("dawnsky", { kind: "solid", id: "slate" });
    // 읽을 수 없는 모양(함수형 색)이 입력이다.
    w.cssVars["--agent"] = "rgb(1, 2, 3)"; // design-preflight-allow
    attach(w);
    expect(w.attrs.has(LIVE_ATTRIBUTE)).toBe(false);
    expect(w.runtime.getPlan().decision).toEqual({ live: false, reason: "unresolved" });
  });
});

describe("모드", () => {
  it("루트에 못 박힌 스킴(data-theme)이 시스템 스킴보다 먼저다", () => {
    const w = world("dawnsky", { kind: "solid", id: "slate" });
    w.attrs.set("data-theme", "dark");
    attach(w);
    expect(w.runtime.getPlan().mode).toBe("dark");
    expect(w.runtime.getPlan().treatment?.mode).toBe("dark");
  });

  it("못 박힌 것이 없으면 시스템 스킴을 따라가고, 바뀌면 다시 센다 (OS의 다크 전환)", () => {
    const w = world("dawnsky", { kind: "solid", id: "slate" });
    attach(w);
    expect(w.runtime.getPlan().mode).toBe("light");
    w.system = "dark";
    w.fire.system();
    expect(w.runtime.getPlan().mode).toBe("dark");
    expect(w.runtime.getPlan().treatment?.alpha).toBeCloseTo(0.76, 5);
  });

  it("한 모드에서만 못 쓰는 테마는 그 모드가 될 때 꺼지고 돌아오면 켜진다", () => {
    const w = world("dawnsky", { kind: "solid", id: "slate" });
    // 다크의 잉크를 바닥과 같게 만들어 하한이 95%를 넘게 한다.
    w.cssVars["--ink"] = `light-dark(${THEMES.dawnsky.light.color.ink.toLowerCase()}, ${THEMES.dawnsky.dark.canvas[1].toLowerCase()})`;
    attach(w);
    expect(w.runtime.getPlan().decision.live).toBe(true);
    w.system = "dark";
    w.fire.system();
    expect(w.runtime.getPlan().decision).toEqual({ live: false, reason: "unavailable" });
    expect(w.attrs.has(LIVE_ATTRIBUTE)).toBe(false);
    expect(w.props.size).toBe(0);
    w.system = "light";
    w.fire.system();
    expect(w.runtime.getPlan().decision.live).toBe(true);
    expect(w.attrs.has(LIVE_ATTRIBUTE)).toBe(true);
  });
});

describe("테마의 색이 바뀔 때(파생 테마가 변수를 비동기로 꽂는 경우)", () => {
  it("루트 변경 신호가 오면 새 색으로 다시 센다", () => {
    const w = world("dawnsky", { kind: "solid", id: "slate" });
    attach(w);
    const before = w.props.get(WALLPAPER_VARS.scrim("light"));
    w.cssVars = varsOf("graphite");
    w.fire.root();
    const after = w.props.get(WALLPAPER_VARS.scrim("light"));
    expect(after).not.toBe(before);
    expect(after).toBe(wallpaperTreatment(wallpaperTokensOf(THEMES.graphite.light), "light").scrim);
  });

  it("띠가 있는 테마를 읽으면 계획이 그것을 말한다", () => {
    const w = world("noeul", { kind: "solid", id: "slate" });
    attach(w);
    expect(w.runtime.getPlan().hasBand).toBe(true);
  });
});

describe("사진", () => {
  const ref: WallpaperRef = { kind: "image", width: 100, height: 80, rev: 3 };

  it("참조가 사진이고 아직 안 읽었으면 읽어 오라고 요청하고, 읽히기 전에는 깔지 않는다", () => {
    const w = world("dawnsky", ref);
    attach(w);
    expect(w.ensureLoaded).toHaveBeenCalledTimes(1);
    expect(w.attrs.has(LIVE_ATTRIBUTE)).toBe(false);
    expect(w.runtime.getPlan().decision.reason).toBe("no-photo");
  });

  it("읽히면 사진을 칠하고 켠다. 같은 번호면 다시 칠하지 않고 번호가 바뀌면 다시 칠한다", () => {
    const w = world("dawnsky", ref);
    attach(w);
    w.photo = { status: "ready", dataUrl: "data:image/jpeg;base64,AAAA", thumb: null, rev: 3 };
    w.fire.photo();
    expect(w.attrs.has(LIVE_ATTRIBUTE)).toBe(true);
    expect(w.layer.style.backgroundImage).toBe('url("data:image/jpeg;base64,AAAA")');
    const paints = () => w.log.filter((line) => line.startsWith("layer image")).length;
    expect(paints()).toBe(1);
    w.fire.photo();
    w.fire.appearance();
    expect(paints()).toBe(1);
    w.photo = { status: "ready", dataUrl: "data:image/jpeg;base64,BBBB", thumb: null, rev: 4 };
    w.fire.photo();
    expect(paints()).toBe(2);
    expect(w.layer.style.backgroundImage).toBe('url("data:image/jpeg;base64,BBBB")');
  });

  it("사진을 잃으면(없음) 꺼진다", () => {
    const w = world("dawnsky", ref);
    w.photo = { status: "ready", dataUrl: "data:image/jpeg;base64,AAAA", thumb: null, rev: 3 };
    attach(w);
    expect(w.attrs.has(LIVE_ATTRIBUTE)).toBe(true);
    w.photo = { status: "none" };
    w.fire.photo();
    expect(w.attrs.has(LIVE_ATTRIBUTE)).toBe(false);
    expect(w.layer.style.backgroundImage).toBe("");
  });
});

describe("띠가 있는 테마: 켜져 있는 동안 루트에 띠 표지를 함께 찍는다 (design-review H-1)", () => {
  it("표지 이름은 CSS가 읽는 이름이다", () => {
    expect(BAND_ATTRIBUTE).toBe("data-wallpaper-band");
  });

  it("노을띠에서 켜지면 그림 → 켜짐 → 띠 표지 순서로 서고, 띠 없는 테마에서는 표지가 서지 않는다", () => {
    const band = world("noeul", { kind: "solid", id: "slate" });
    attach(band);
    expect(band.attrs.get(LIVE_ATTRIBUTE)).toBe("");
    expect(band.attrs.get(BAND_ATTRIBUTE)).toBe("");
    const live = band.log.indexOf(`set ${LIVE_ATTRIBUTE}`);
    expect(band.log.indexOf(`set ${BAND_ATTRIBUTE}`)).toBeGreaterThan(live);
    for (const theme of ["dawnsky", "graphite"] as const) {
      const flat = world(theme, { kind: "solid", id: "slate" });
      attach(flat);
      expect(flat.attrs.get(LIVE_ATTRIBUTE), theme).toBe("");
      expect(flat.attrs.has(BAND_ATTRIBUTE), theme).toBe(false);
    }
  });

  it("꺼지면 띠 표지가 켜짐보다 먼저 걷힌다 (켜짐 없이 표지만 남지 않는다)", () => {
    const w = world("noeul", { kind: "solid", id: "slate" });
    attach(w);
    w.flags.reduceTransparency = true;
    w.fire.reduce();
    expect(w.attrs.has(LIVE_ATTRIBUTE)).toBe(false);
    expect(w.attrs.has(BAND_ATTRIBUTE)).toBe(false);
    expect(w.log.lastIndexOf(`remove ${BAND_ATTRIBUTE}`)).toBeLessThan(w.log.lastIndexOf(`remove ${LIVE_ATTRIBUTE}`));
  });

  it("테마가 띠 없음에서 띠 있음으로 바뀌면 켜진 채로 표지만 따라온다 (그림은 다시 칠하지 않는다)", () => {
    const w = world("dawnsky", { kind: "solid", id: "slate" });
    attach(w);
    expect(w.attrs.has(BAND_ATTRIBUTE)).toBe(false);
    const paints = w.log.filter((line) => line.startsWith("layer color")).length;
    w.cssVars = varsOf("noeul");
    w.fire.root();
    expect(w.attrs.get(LIVE_ATTRIBUTE)).toBe("");
    expect(w.attrs.get(BAND_ATTRIBUTE)).toBe("");
    expect(w.log.filter((line) => line.startsWith("layer color")).length).toBe(paints);
    w.cssVars = varsOf("graphite");
    w.fire.root();
    expect(w.attrs.has(BAND_ATTRIBUTE)).toBe(false);
    expect(w.attrs.get(LIVE_ATTRIBUTE)).toBe("");
  });

  it("detach는 띠 표지도 걷는다", () => {
    const w = world("noeul", { kind: "solid", id: "slate" });
    attach(w);
    w.runtime.detach();
    expect(w.attrs.size).toBe(0);
  });
});

describe("창이 다시 앞에 오면 접근성을 한 번 다시 읽는다 (WKWebView는 미디어 질의의 change를 쏘지 않거나 늦게 쏜다)", () => {
  it("대비 높이기가 change 없이 켜져도 돌아오는 순간 그림이 걷히고, 꺼진 채 돌아오면 다시 선다", () => {
    const w = world("dawnsky", { kind: "solid", id: "slate" });
    attach(w);
    expect(w.attrs.get(LIVE_ATTRIBUTE)).toBe("");
    // 시스템 설정에서 켰지만 change는 오지 않았다: 앱은 아직 모른다.
    w.flags.increaseContrast = true;
    expect(w.attrs.get(LIVE_ATTRIBUTE)).toBe("");
    w.fire.wake();
    expect(w.attrs.has(LIVE_ATTRIBUTE)).toBe(false);
    expect(w.runtime.getPlan().decision.reason).toBe("increase-contrast");
    w.flags.increaseContrast = false;
    w.fire.wake();
    expect(w.attrs.get(LIVE_ATTRIBUTE)).toBe("");
  });

  it("바뀐 것이 없으면 돌아와도 DOM을 다시 쓰지 않는다", () => {
    const w = world("dawnsky", { kind: "solid", id: "slate" });
    attach(w);
    const writes = w.log.length;
    w.fire.wake();
    w.fire.wake();
    expect(w.log.length).toBe(writes);
  });

  it("detach하면 돌아와도 아무 일도 없다 (구독을 푼다)", () => {
    const w = world("dawnsky", { kind: "solid", id: "slate" });
    attach(w);
    w.runtime.detach();
    w.flags.increaseContrast = true;
    w.fire.wake();
    expect(w.attrs.size).toBe(0);
  });
});

// ---- 움직이는 배경 그리기 · 멈춤 · 빠져나갈 길 (#6628) ---------------------------

function animatedWorld(options: { pendingGuard?: boolean; animatedOpen?: boolean } = {}) {
  const attrs = new Map<string, string>();
  const layerAttrs = new Map<string, string>();
  const props = new Map<string, string>();
  const storageMap = new Map<string, string>();
  const guard = createWallpaperCrashGuard({
    getItem: (k) => storageMap.get(k) ?? null,
    setItem: (k, v) => { storageMap.set(k, v); },
    removeItem: (k) => { storageMap.delete(k); },
  });
  if (options.pendingGuard) guard.markDrawing(9);

  const listeners = {
    appearance: new Set<() => void>(),
    photo: new Set<() => void>(),
    system: new Set<() => void>(),
    reduceTransparency: new Set<() => void>(),
    increaseContrast: new Set<() => void>(),
    reduceMotion: new Set<() => void>(),
    lowPower: new Set<() => void>(),
    windowHidden: new Set<() => void>(),
    root: new Set<() => void>(),
  };
  const fire = (set: Set<() => void>) => () => { for (const l of [...set]) l(); };
  const sub = (set: Set<() => void>) => (l: () => void) => { set.add(l); return () => { set.delete(l); }; };

  const layer = {
    style: { backgroundColor: "", backgroundImage: "" },
    setAttribute: (k: string, v: string) => { layerAttrs.set(k, v); },
    removeAttribute: (k: string) => { layerAttrs.delete(k); },
  };
  const state = {
    appearance: { wallpaper: { kind: "image", width: 100, height: 80, rev: 9 } as WallpaperRef | undefined, animateWallpaper: true as boolean | undefined },
    photo: {
      status: "ready",
      dataUrl: "data:image/jpeg;base64,STILL",
      thumb: "data:image/jpeg;base64,THUMB",
      rev: 9,
      animatedDataUrl: "data:image/gif;base64,ANIM",
      animatedFormat: "gif",
    } as PhotoView,
    reduceTransparency: false,
    increaseContrast: false,
    reduceMotion: false,
    lowPower: false,
    windowHidden: false,
  };
  let finishFrame: (() => void) | null = null;
  let failFrame: ((reason?: "timeout" | "error") => void) | null = null;
  const guardSeenAtPaint: boolean[] = [];

  const runtime = createWallpaperRuntime({
    root: {
      getAttribute: (name) => attrs.get(name) ?? null,
      setAttribute: (name, value) => { attrs.set(name, value); },
      removeAttribute: (name) => { attrs.delete(name); },
      style: {
        setProperty: (name, value) => { props.set(name, value); },
        removeProperty: (name) => { props.delete(name); },
      },
    },
    readVar: (name) => varsOf("dawnsky")[name] ?? "",
    appearance: { get: () => state.appearance, subscribe: sub(listeners.appearance) },
    clearWallpaper: () => { delete state.appearance.wallpaper; fire(listeners.appearance)(); },
    photo: { get: () => state.photo, subscribe: sub(listeners.photo), ensureLoaded: vi.fn() },
    systemScheme: { get: () => "light", subscribe: sub(listeners.system) },
    reduceTransparency: { matches: () => state.reduceTransparency, subscribe: sub(listeners.reduceTransparency) },
    increaseContrast: { matches: () => state.increaseContrast, subscribe: sub(listeners.increaseContrast) },
    reduceMotion: { matches: () => state.reduceMotion, subscribe: sub(listeners.reduceMotion) },
    lowPower: { matches: () => state.lowPower, subscribe: sub(listeners.lowPower) },
    windowHidden: { matches: () => state.windowHidden, subscribe: sub(listeners.windowHidden) },
    crashGuard: guard,
    animatedOpen: options.animatedOpen === undefined ? undefined : () => options.animatedOpen!,
    confirmAnimatedFrame: (_url, onPainted, onError) => {
      guardSeenAtPaint.push(guard.hasPending());
      finishFrame = onPainted;
      failFrame = onError;
      return () => {
        finishFrame = null;
        failFrame = null;
      };
    },
    observeRoot: sub(listeners.root),
  });

  return {
    attrs,
    layerAttrs,
    layer,
    state,
    guard,
    guardSeenAtPaint,
    runtime,
    attach: () => runtime.attach(layer as unknown as HTMLElement),
    completeFirstFrame: () => finishFrame?.(),
    failFirstFrame: (reason?: "timeout" | "error") => failFrame?.(reason),
    fire: {
      appearance: fire(listeners.appearance),
      reduceMotion: fire(listeners.reduceMotion),
      lowPower: fire(listeners.lowPower),
      windowHidden: fire(listeners.windowHidden),
      reduceTransparency: fire(listeners.reduceTransparency),
      increaseContrast: fire(listeners.increaseContrast),
    },
  };
}

describe("움직이는 배경 그리기 · 멈춤 · 빠져나갈 길 (#6628)", () => {
  it("동작 줄이기에서 원본 요소 0 · 멈춘 첫 장 1이고, 해제하면 다시 원본이 그려진다", () => {
    const w = animatedWorld();
    w.state.reduceMotion = true;
    w.attach();
    expect(w.layer.style.backgroundImage).toBe('url("data:image/jpeg;base64,STILL")');
    expect(w.layer.style.backgroundImage).not.toContain("data:image/gif");
    expect(w.layerAttrs.get(FRAME_ATTRIBUTE)).toBe("still");
    expect(w.runtime.getPlan().motion).toEqual({ play: false, stopReason: "reduce-motion" });

    w.state.reduceMotion = false;
    w.fire.reduceMotion();
    expect(w.layer.style.backgroundImage).toBe('url("data:image/gif;base64,ANIM")');
    expect(w.layerAttrs.get(FRAME_ATTRIBUTE)).toBe("animated");
  });

  it("배경 움직이기 스위치를 끄면 원본 0 · 멈춘 첫 장 1, 다시 켜면 원본 1이고 고른 배경은 그대로다", () => {
    const w = animatedWorld();
    w.attach();
    expect(w.layer.style.backgroundImage).toBe('url("data:image/gif;base64,ANIM")');

    w.state.appearance.animateWallpaper = false;
    w.fire.appearance();
    expect(w.layer.style.backgroundImage).toBe('url("data:image/jpeg;base64,STILL")');
    expect(w.layerAttrs.get(FRAME_ATTRIBUTE)).toBe("still");
    expect(w.state.appearance.wallpaper).toEqual({ kind: "image", width: 100, height: 80, rev: 9 });

    w.state.appearance.animateWallpaper = true;
    w.fire.appearance();
    expect(w.layer.style.backgroundImage).toBe('url("data:image/gif;base64,ANIM")');
    expect(w.layerAttrs.get(FRAME_ATTRIBUTE)).toBe("animated");
  });

  it("저전력과 가려진 창에서는 멈춘 첫 장으로 바뀌고, 돌아오면 다시 움직인다", () => {
    const w = animatedWorld();
    w.attach();
    expect(w.layer.style.backgroundImage).toBe('url("data:image/gif;base64,ANIM")');

    w.state.lowPower = true;
    w.fire.lowPower();
    expect(w.layer.style.backgroundImage).toBe('url("data:image/jpeg;base64,STILL")');
    w.state.lowPower = false;
    w.fire.lowPower();
    expect(w.layer.style.backgroundImage).toBe('url("data:image/gif;base64,ANIM")');

    w.state.windowHidden = true;
    w.fire.windowHidden();
    expect(w.layer.style.backgroundImage).toBe('url("data:image/jpeg;base64,STILL")');
    w.state.windowHidden = false;
    w.fire.windowHidden();
    expect(w.layer.style.backgroundImage).toBe('url("data:image/gif;base64,ANIM")');
  });

  it("빠져나갈 길: 그리기 시작 때 표시를 남기고 첫 장이 그려지면 표시 0, 표시가 남은 채 시작하면 원본 0 · 멈춘 첫 장 1", () => {
    // 1) 정상 시작: 그리기 시작 직전 표시 남김 → 첫 장 완료 후 표시 0
    const normal = animatedWorld();
    normal.attach();
    expect(normal.guardSeenAtPaint).toEqual([true]);
    expect(normal.guard.hasPending()).toBe(true);
    normal.completeFirstFrame();
    expect(normal.guard.hasPending()).toBe(false);

    // 2) 표시가 남은 채 시작(지난번 크래시): 원본 0 · 멈춘 첫 장 1 · crashGuardTripped = true
    const crashed = animatedWorld({ pendingGuard: true });
    crashed.attach();
    expect(crashed.runtime.getPlan().crashGuardTripped).toBe(true);
    expect(crashed.runtime.getPlan().motion).toEqual({ play: false, stopReason: "crash-guard" });
    expect(crashed.layer.style.backgroundImage).toBe('url("data:image/jpeg;base64,STILL")');
    expect(crashed.layer.style.backgroundImage).not.toContain("data:image/gif");
    expect(crashed.layerAttrs.get(FRAME_ATTRIBUTE)).toBe("still");

    // 「움직임 끄기」 실행: 표시 0 · 멈춘 첫 장 유지
    crashed.state.appearance.animateWallpaper = false;
    crashed.runtime.clearCrashGuard();
    expect(crashed.guard.hasPending()).toBe(false);
    expect(crashed.runtime.getPlan().crashGuardTripped).toBe(false);
    expect(crashed.layer.style.backgroundImage).toBe('url("data:image/jpeg;base64,STILL")');
  });

  it("시간 초과로 멈춘 첫 장은 표시를 남기지 않아 다음 시작에서 한 번 더 시도하고, 디코드 실패는 표시를 남긴다", () => {
    const slow = animatedWorld();
    slow.attach();
    expect(slow.guard.hasPending()).toBe(true);
    slow.failFirstFrame("timeout");
    // 이번 실행은 멈춘 첫 장, 표시는 0 → 다음 시작은 굳지 않고 원본을 다시 시도한다.
    expect(slow.runtime.getPlan().crashGuardTripped).toBe(true);
    expect(slow.layerAttrs.get(FRAME_ATTRIBUTE)).toBe("still");
    expect(slow.guard.hasPending()).toBe(false);
    const nextStart = animatedWorld();
    nextStart.attach();
    expect(nextStart.runtime.getPlan().crashGuardTripped).toBe(false);
    expect(nextStart.layerAttrs.get(FRAME_ATTRIBUTE)).toBe("animated");

    const broken = animatedWorld();
    broken.attach();
    broken.failFirstFrame("error");
    expect(broken.runtime.getPlan().crashGuardTripped).toBe(true);
    expect(broken.guard.hasPending()).toBe(true);
  });

  it("끄는 상수가 닫혀 있으면 움직이는 원본을 그리지 않고 멈춘 첫 장만 그린다", () => {
    const w = animatedWorld({ animatedOpen: false });
    w.attach();
    expect(w.layer.style.backgroundImage).toBe('url("data:image/jpeg;base64,STILL")');
    expect(w.layerAttrs.get(FRAME_ATTRIBUTE)).toBe("still");
  });

  it("앱이 켜진 채 그리다 멈추거나(시간 초과) 디코드가 실패하면 빠져나갈 길로 전환한다", async () => {
    vi.useFakeTimers();
    const originalImage = globalThis.Image;
    const originalRaf = globalThis.requestAnimationFrame;
    const originalCancelRaf = globalThis.cancelAnimationFrame;

    type FakeImgInstance = {
      decoding: string;
      src: string;
      onload: (() => void) | null;
      onerror: (() => void) | null;
      decode: () => Promise<void>;
    };
    const createdImages: FakeImgInstance[] = [];
    let nextDecode: () => Promise<void> = () => Promise.resolve();

    class FakeImage implements FakeImgInstance {
      decoding = "";
      src = "";
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      decode() {
        return nextDecode();
      }
      constructor() {
        createdImages.push(this);
      }
    }

    (globalThis as unknown as { Image: typeof FakeImage }).Image = FakeImage;
    (globalThis as unknown as { requestAnimationFrame: (cb: () => void) => number }).requestAnimationFrame = (cb) =>
      setTimeout(cb, 16) as unknown as number;
    (globalThis as unknown as { cancelAnimationFrame: (id: number) => void }).cancelAnimationFrame = (id) =>
      clearTimeout(id as unknown as ReturnType<typeof setTimeout>);

    try {
      // 1) 앱이 켜진 채 onload/decode가 응답 없이 멈춘 경우: 시간 초과 시 onError로 빠져나갈 길 발동.
      const onPaintedHang = vi.fn();
      const onErrorHang = vi.fn();
      const cancelHang = browserConfirmAnimatedFrame("data:image/gif;base64,HANG", onPaintedHang, onErrorHang, 500);
      expect(onErrorHang).not.toHaveBeenCalled();
      vi.advanceTimersByTime(500);
      expect(onErrorHang).toHaveBeenCalledTimes(1);
      expect(onErrorHang).toHaveBeenCalledWith("timeout");
      expect(onPaintedHang).not.toHaveBeenCalled();
      cancelHang();

      // 2) 앱이 켜진 채 img.decode()가 거부된 경우: onError 발동(가드를 지우지 않음).
      nextDecode = () => Promise.reject(new Error("decode failed"));
      const onPaintedReject = vi.fn();
      const onErrorReject = vi.fn();
      const cancelReject = browserConfirmAnimatedFrame("data:image/gif;base64,BAD", onPaintedReject, onErrorReject, 500);
      createdImages.at(-1)?.onload?.();
      await Promise.resolve();
      await Promise.resolve();
      expect(onErrorReject).toHaveBeenCalledTimes(1);
      expect(onPaintedReject).not.toHaveBeenCalled();
      cancelReject();

      // 3) 양성 대조: 정상 디코드 + 2×rAF 완료 시 onPainted 호출, 시간 초과 타이머는 정리됨.
      nextDecode = () => Promise.resolve();
      const onPaintedOk = vi.fn();
      const onErrorOk = vi.fn();
      const cancelOk = browserConfirmAnimatedFrame("data:image/gif;base64,OK", onPaintedOk, onErrorOk, 500);
      createdImages.at(-1)?.onload?.();
      await Promise.resolve();
      vi.advanceTimersByTime(32);
      expect(onPaintedOk).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1000);
      expect(onErrorOk).not.toHaveBeenCalled();
      cancelOk();

      // 4) 숨은 탭 흉내: rAF가 멈추고 문서가 숨어 있으면 시간 초과를 세지 않고, 보이면 남은 만큼 다시 센다.
      (globalThis as unknown as { requestAnimationFrame: (cb: () => void) => number }).requestAnimationFrame = () => 1;
      const docListeners = new Set<() => void>();
      const fakeDoc = {
        visibilityState: "hidden" as "hidden" | "visible",
        addEventListener: (_n: string, l: () => void) => { docListeners.add(l); },
        removeEventListener: (_n: string, l: () => void) => { docListeners.delete(l); },
      };
      const setVisibility = (v: "hidden" | "visible") => {
        fakeDoc.visibilityState = v;
        for (const l of [...docListeners]) l();
      };
      vi.stubGlobal("document", fakeDoc);
      try {
        nextDecode = () => Promise.resolve();
        const onPaintedHidden = vi.fn();
        const onErrorHidden = vi.fn();
        const cancelHidden = browserConfirmAnimatedFrame("data:image/gif;base64,HIDDEN", onPaintedHidden, onErrorHidden, 500);
        createdImages.at(-1)?.onload?.();
        await Promise.resolve();
        await Promise.resolve();
        vi.advanceTimersByTime(60_000); // 숨은 채로 한참
        expect(onErrorHidden).not.toHaveBeenCalled();
        expect(onPaintedHidden).not.toHaveBeenCalled();
        setVisibility("visible");
        vi.advanceTimersByTime(499);
        expect(onErrorHidden).not.toHaveBeenCalled();
        // 보이는 채 400ms 더 지나기 전에 다시 숨으면 멈췄다가 남은 만큼만 센다.
        setVisibility("hidden");
        vi.advanceTimersByTime(60_000);
        expect(onErrorHidden).not.toHaveBeenCalled();
        setVisibility("visible");
        vi.advanceTimersByTime(1);
        expect(onErrorHidden).toHaveBeenCalledTimes(1);
        expect(onErrorHidden).toHaveBeenCalledWith("timeout");
        cancelHidden();
        expect(docListeners.size).toBe(0);
      } finally {
        vi.unstubAllGlobals();
      }
    } finally {
      vi.useRealTimers();
      (globalThis as unknown as { Image: typeof originalImage }).Image = originalImage;
      (globalThis as unknown as { requestAnimationFrame: typeof originalRaf }).requestAnimationFrame = originalRaf;
      (globalThis as unknown as { cancelAnimationFrame: typeof originalCancelRaf }).cancelAnimationFrame =
        originalCancelRaf;
    }
  });
});
