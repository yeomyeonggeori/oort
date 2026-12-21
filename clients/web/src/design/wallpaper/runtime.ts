import { useSyncExternalStore } from "react";
import { isWallpaperAnimationEnabled, type WallpaperRef } from "@momo/core/design/appearance";
import type { Mode } from "@momo/core/design/themes";
import { WALLPAPER_MIN_WINDOW_PX, isKnownWallpaper } from "@momo/core/design/wallpaper";
import {
  getEffectiveAppearance,
  isTryOnActive,
  subscribeEffectiveAppearance,
  subscribeSystemScheme,
  systemScheme,
  updateAppearance,
} from "@/design/theme";
import { isMacDesktop } from "@/lib/tauri";
import { ANIMATED_WALLPAPER_OPEN } from "./animatedFlag";
import { defaultWallpaperCrashGuard, type WallpaperCrashGuard } from "./crashGuard";
import { readDomTokens } from "./domTokens";
import { EMPTY_PLAN, planWallpaper, type LayerPaint, type PlanInput, type WallpaperPlan } from "./plan";
import { wallpaperStore, type PhotoView } from "./store";

// =============================================================================
// 배경화면을 문서에 올리는 일 (ADR-0189 증보 3 D4, AP-4 #4191).
//
// 입력이 바뀔 때마다 계획(`plan.ts`)을 다시 세우고 DOM에 옮긴다. 하는 일은 셋뿐이다.
//   · 루트 `data-wallpaper-live`: **실제로 깔릴 때만** 켠다. 외양 레코드가 찍는 `data-wallpaper`(종류)는 선택을
//     말하고, 접근성이 꺼도·이 테마에서 못 써도·사진이 아직 없어도 남아 있다. CSS의 scrim·보정 규칙은 이 속성에만
//     걸려서, 선택은 있으나 그림이 없는 동안 평평한 scrim만 서는 일이 없다. 저장소의 속성 표(`rootStamp`)는 건드리지 않는다.
//   · 루트 변수(`--wallpaper-*`): scrim 색과 보정한 역할. 깔릴 때만 꽂고 끄면 모두 걷는다(잔존 0).
//   · 배경 요소(`[data-wallpaper-layer]`)의 `backgroundColor`·`backgroundImage`: CSSOM으로 **그림이 바뀔 때만** 한 번.
//     사진은 약 2MB 문자열이라 상속되는 커스텀 프로퍼티가 아니라 이 요소의 속성에 싣는다(JSX `style=`도 아니다).
//
// 다시 세우는 계기는 외양 레코드, 시스템 스킴, 시스템 접근성 두 가지, 사진 상태, 그리고 **루트의 색이 바뀌는 순간**이다.
// 마지막은 파생 테마(AP-1b)가 자기 변수를 비동기로 꽂는 경우를 따라가려는 것이다. 이 모듈이 꽂는 변수도 루트의
// `style`을 바꾸므로 같은 계기를 한 번 더 부르지만, 입력이 같으면 서명이 같아서 아무것도 하지 않는다.
// =============================================================================

export const LIVE_ATTRIBUTE = "data-wallpaper-live";
/**
 * 켜져 있는 동안 이 테마의 사이드바에 띠(`--band`)가 있는가. 띠는 scrim 위에 불투명하게 서므로, 띠 위에 서는 열(사이드바·펼친
 * 상단 줄·설정 목록 열)의 호스트는 scrim 위의 사진이 아니라 띠다. 보정색은 scrim 최악 합성에 맞춘 값이라 그 열에서는 맞지 않아서,
 * CSS는 이 속성이 있으면 그 세 자리의 보정을 하지 않는다(`wallpaper.css`). 켜지지 않았으면 찍지 않는다.
 */
export const BAND_ATTRIBUTE = "data-wallpaper-band";
/** 배경 요소가 지금 실제로 움직이는 원본(`animated`)인지 멈춘 그림(`still`)인지 표시한다. */
export const FRAME_ATTRIBUTE = "data-wallpaper-frame";

interface MediaFlag {
  matches(): boolean;
  subscribe(listener: () => void): () => void;
}

export type ConfirmAnimatedFrame = (
  dataUrl: string,
  onPainted: () => void,
  onError: (reason?: "timeout" | "error") => void
) => () => void;

export interface WallpaperRuntimeDeps {
  root: {
    getAttribute(name: string): string | null;
    setAttribute(name: string, value: string): void;
    removeAttribute(name: string): void;
    style: { setProperty(name: string, value: string): unknown; removeProperty(name: string): unknown };
  };
  /** 루트의 계산된 값. */
  readVar(name: string): string;
  appearance: {
    get(): { wallpaper?: WallpaperRef; animateWallpaper?: boolean };
    subscribe(listener: () => void): () => void;
  };
  /** 참조가 모르는 id를 가리킬 때 「없음」으로 거둔다. */
  clearWallpaper(): void;
  photo: { get(): PhotoView; subscribe(listener: () => void): () => void; ensureLoaded(): void };
  systemScheme: { get(): Mode; subscribe(listener: () => void): () => void };
  macDesktop?: boolean;
  reduceTransparency: MediaFlag;
  increaseContrast: MediaFlag;
  /** 시스템 「동작 줄이기」(`prefers-reduced-motion: reduce`). 주지 않으면 false. */
  reduceMotion?: MediaFlag;
  /** 웹뷰가 알려 주는 저전력 · 데이터 절약 신호. 주지 않으면 false. */
  lowPower?: MediaFlag;
  /** 창이 가려지거나 뒤로 갔는가(`document.visibilityState === "hidden"`). 주지 않으면 false. */
  windowHidden?: MediaFlag;
  /** 움직이는 배경 빠져나갈 길(그리기 시작 표시). 주지 않으면 비활성. */
  crashGuard?: WallpaperCrashGuard;
  /** 움직이는 배경 끄는 상수(시험 주입용, 기본 `ANIMATED_WALLPAPER_OPEN`). */
  animatedOpen?: () => boolean;
  /** 움직이는 배경 첫 장 디코드 · 페인트 완료 확인 포트. 완료 뒤 빠져나갈 길 표시를 지운다. */
  confirmAnimatedFrame?: ConfirmAnimatedFrame;
  /** 루트의 색을 바꿀 수 있는 속성이 바뀔 때 부른다. */
  observeRoot(listener: () => void): () => void;
  /**
   * 창이 다시 앞에 왔을 때(초점·보임) 부른다. 시스템 설정에서 「대비 높이기」를 켜고 앱으로 돌아오는 것이 접근성을 바꾸는 보통의
   * 길인데, WKWebView(데스크탑 셸)는 미디어 질의 값을 바꾸고도 `change`를 쏘지 않거나 늦게 쏜다(`design/systemScheme.ts`의 같은
   * 사정). 그래서 돌아올 때 한 번 다시 읽는다. 입력이 같으면 서명이 같아 아무 일도 하지 않는다. 주지 않으면 이 길은 없다.
   */
  onWake?(listener: () => void): () => void;
}

interface WallpaperRuntime {
  attach(layer: HTMLElement): void;
  detach(): void;
  getPlan(): WallpaperPlan;
  subscribe(listener: () => void): () => void;
  /** 빠져나갈 길 표시를 지우고 상태를 갱신한다(「움직임 끄기」 등). */
  clearCrashGuard(): void;
}

/** Keep local photo URLs on painted elements, never in inherited variables. */
export function paintWallpaper(element: HTMLElement, paint: Pick<LayerPaint, "backgroundColor" | "backgroundImage">) {
  element.style.backgroundColor = paint.backgroundColor;
  element.style.backgroundImage = paint.backgroundImage;
}

function setLayerFrame(element: HTMLElement, frame: "animated" | "still" | null): void {
  if (typeof element.setAttribute !== "function" || typeof element.removeAttribute !== "function") return;
  if (frame === null) element.removeAttribute(FRAME_ATTRIBUTE);
  else element.setAttribute(FRAME_ATTRIBUTE, frame);
}

export function createWallpaperRuntime(deps: WallpaperRuntimeDeps): WallpaperRuntime {
  let layer: HTMLElement | null = null;
  let plan: WallpaperPlan = EMPTY_PLAN;
  let signature = "";
  let paintedKey = "";
  let unsubscribe: (() => void)[] = [];
  let cancelFrameConfirm: (() => void) | null = null;
  let crashGuardChecked = false;
  let crashGuardTripped = false;
  let lastImageRev: number | undefined;
  const appliedVars = new Map<string, string>();
  const listeners = new Set<() => void>();

  function isAnimatedOpen(): boolean {
    return deps.animatedOpen ? deps.animatedOpen() : ANIMATED_WALLPAPER_OPEN;
  }

  function effectiveMode(): Mode {
    const pinned = deps.root.getAttribute("data-theme");
    return pinned === "light" || pinned === "dark" ? pinned : deps.systemScheme.get();
  }

  function inputs(): PlanInput {
    const appearance = deps.appearance.get();
    return {
      ref: appearance.wallpaper,
      macDesktop: deps.macDesktop,
      mode: effectiveMode(),
      dom: readDomTokens(deps.readVar),
      reduceTransparency: deps.reduceTransparency.matches(),
      increaseContrast: deps.increaseContrast.matches(),
      photo: deps.photo.get(),
      animateWallpaper: isWallpaperAnimationEnabled(appearance),
      reduceMotion: deps.reduceMotion?.matches() ?? false,
      lowPower: deps.lowPower?.matches() ?? false,
      windowHidden: deps.windowHidden?.matches() ?? false,
      crashGuardTripped,
      animatedOpen: isAnimatedOpen(),
    };
  }

  function signatureOf(input: PlanInput): string {
    const photo =
      input.photo.status === "ready"
        ? `ready:${input.photo.rev}:${input.photo.animatedDataUrl ? "anim" : "still"}`
        : input.photo.status;
    return JSON.stringify([
      input.ref ?? null,
      input.mode,
      input.dom,
      input.reduceTransparency,
      input.increaseContrast,
      photo,
      input.animateWallpaper ?? true,
      input.reduceMotion ?? false,
      input.lowPower ?? false,
      input.windowHidden ?? false,
      input.crashGuardTripped ?? false,
      input.animatedOpen ?? true,
    ]);
  }

  function setBand(on: boolean): void {
    const root = deps.root;
    const has = root.getAttribute(BAND_ATTRIBUTE) !== null;
    if (on && !has) root.setAttribute(BAND_ATTRIBUTE, "");
    else if (!on && has) root.removeAttribute(BAND_ATTRIBUTE);
  }

  function stopFrameConfirm(): void {
    if (cancelFrameConfirm !== null) {
      cancelFrameConfirm();
      cancelFrameConfirm = null;
    }
  }

  function apply(next: WallpaperPlan, photo: PhotoView): void {
    const root = deps.root;
    const live = next.decision.live && next.paint !== null;
    const want: Readonly<Record<string, string>> = live ? next.vars : {};
    for (const name of [...appliedVars.keys()]) {
      if (!(name in want)) {
        root.style.removeProperty(name);
        appliedVars.delete(name);
      }
    }
    for (const [name, value] of Object.entries(want)) {
      if (appliedVars.get(name) === value) continue;
      root.style.setProperty(name, value);
      appliedVars.set(name, value);
    }
    if (live && next.paint !== null) {
      // 그림을 먼저 칠하고 속성을 켠다: 요소가 보이는 첫 프레임에 이미 그림이 있다.
      if (layer !== null && paintedKey !== next.paint.key) {
        stopFrameConfirm();
        if (next.paint.animated === true) {
          const rev = photo.status === "ready" ? photo.rev : 0;
          const animatedUrl = photo.status === "ready" ? (photo.animatedDataUrl ?? "") : "";
          // ADR-0174 M2 빠져나갈 길: 움직이는 원본을 그리기 직전 이 기기에 동기 표시를 남긴다.
          deps.crashGuard?.markDrawing(rev);
          paintWallpaper(layer, next.paint);
          setLayerFrame(layer, "animated");
          paintedKey = next.paint.key;
          if (deps.confirmAnimatedFrame && animatedUrl !== "") {
            const expectedKey = next.paint.key;
            cancelFrameConfirm = deps.confirmAnimatedFrame(
              animatedUrl,
              () => {
                if (paintedKey === expectedKey) deps.crashGuard?.clear();
              },
              (reason) => {
                if (paintedKey !== expectedKey) return;
                crashGuardTripped = true;
                // 보이는 상태의 시간 초과는 이번 실행만 멈춘 첫 장으로 두고 표시는 지워 다음 시작에서 한 번 더 시도한다
                // (느린 기기 · 큰 GIF가 굳지 않게). 디코드 거부는 진짜 실패라 표시를 남긴다.
                if (reason === "timeout") deps.crashGuard?.clear();
                sync();
              }
            );
          } else {
            // 확인 포트가 없는 가짜 런타임(단위 시험)에서는 별도 취소 없이 동기 표시만 남기고
            // 포트가 주입된 시험이 첫 장 완료 시점을 직접 검증한다.
            deps.crashGuard?.clear();
          }
        } else {
          if (!crashGuardTripped) deps.crashGuard?.clear();
          paintWallpaper(layer, next.paint);
          setLayerFrame(layer, "still");
          paintedKey = next.paint.key;
        }
      }
      if (root.getAttribute(LIVE_ATTRIBUTE) === null) root.setAttribute(LIVE_ATTRIBUTE, "");
      setBand(next.hasBand);
    } else {
      // 속성을 먼저 끄고 그림을 걷는다. 띠 표지는 켜짐보다 먼저 걷는다(켜짐 없이 표지만 남지 않는다).
      stopFrameConfirm();
      if (!crashGuardTripped) deps.crashGuard?.clear();
      setBand(false);
      if (root.getAttribute(LIVE_ATTRIBUTE) !== null) root.removeAttribute(LIVE_ATTRIBUTE);
      if (layer !== null && paintedKey !== "") {
        layer.style.backgroundColor = "";
        layer.style.backgroundImage = "";
        setLayerFrame(layer, null);
        paintedKey = "";
      }
    }
  }

  function sync(): void {
    if (layer === null) return;
    const appearance = deps.appearance.get();
    const ref = appearance.wallpaper;
    // 다른 배경으로 바뀌거나 새 사진이 저장되면 이전 배경의 빠져나갈 길 상태를 정리한다.
    const currentImageRev = ref?.kind === "image" ? ref.rev : undefined;
    if (
      crashGuardTripped &&
      (ref?.kind !== "image" || (lastImageRev !== undefined && currentImageRev !== lastImageRev))
    ) {
      crashGuardTripped = false;
      deps.crashGuard?.clear();
    }
    lastImageRev = currentImageRev;

    const input = inputs();
    // 모르는 id(다른 버전이 쓴 값)는 「없음」으로 거둔다. 거두면 외양 레코드가 알려서 다시 온다.
    if (input.ref !== undefined && !isKnownWallpaper(input.ref)) {
      deps.clearWallpaper();
      return;
    }
    // 참조가 사진이면 바이트를 읽어 온다(이미 읽었거나 읽는 중이면 아무 일도 없다).
    if (input.ref?.kind === "image" && input.photo.status === "none") deps.photo.ensureLoaded();
    const sig = signatureOf(input);
    if (sig === signature) return;
    signature = sig;
    plan = planWallpaper(input);
    apply(plan, input.photo);
    for (const listener of [...listeners]) listener();
  }

  return {
    attach(element) {
      if (layer !== null) this.detach();
      layer = element;
      signature = "";
      // 시작 시 한 번 빠져나갈 길 표시를 읽는다: 지난번 시작이 그리기 중 멈췄다면 멈춘 첫 장으로 뜬다.
      if (!crashGuardChecked) {
        crashGuardChecked = true;
        crashGuardTripped = isAnimatedOpen() && (deps.crashGuard?.hasPending() ?? false);
        const ref = deps.appearance.get().wallpaper;
        lastImageRev = ref?.kind === "image" ? ref.rev : undefined;
      }
      unsubscribe = [
        deps.appearance.subscribe(sync),
        deps.photo.subscribe(sync),
        deps.systemScheme.subscribe(sync),
        deps.reduceTransparency.subscribe(sync),
        deps.increaseContrast.subscribe(sync),
        ...(deps.reduceMotion ? [deps.reduceMotion.subscribe(sync)] : []),
        ...(deps.lowPower ? [deps.lowPower.subscribe(sync)] : []),
        ...(deps.windowHidden ? [deps.windowHidden.subscribe(sync)] : []),
        deps.observeRoot(sync),
        ...(deps.onWake ? [deps.onWake(sync)] : []),
      ];
      sync();
    },

    detach() {
      stopFrameConfirm();
      for (const off of unsubscribe) off();
      unsubscribe = [];
      // 앱 셸이 사라지면(로그아웃) 루트에 아무것도 남기지 않는다.
      const root = deps.root;
      setBand(false);
      if (root.getAttribute(LIVE_ATTRIBUTE) !== null) root.removeAttribute(LIVE_ATTRIBUTE);
      for (const name of appliedVars.keys()) root.style.removeProperty(name);
      appliedVars.clear();
      if (layer !== null) {
        layer.style.backgroundColor = "";
        layer.style.backgroundImage = "";
        setLayerFrame(layer, null);
      }
      paintedKey = "";
      layer = null;
      signature = "";
      plan = EMPTY_PLAN;
      for (const listener of [...listeners]) listener();
    },

    getPlan: () => plan,

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    clearCrashGuard() {
      crashGuardTripped = false;
      deps.crashGuard?.clear();
      sync();
    },
  };
}

// ---- 브라우저에 붙이는 한 벌 -----------------------------------------------------

function mediaFlag(query: string): MediaFlag {
  const list = typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(query) : null;
  return {
    matches: () => list?.matches ?? false,
    subscribe(listener) {
      if (list === null) return () => undefined;
      list.addEventListener("change", listener);
      return () => list.removeEventListener("change", listener);
    },
  };
}

function lowPowerFlag(): MediaFlag {
  const reducedData = mediaFlag("(prefers-reduced-data: reduce)");
  type ConnectionLike = { saveData?: boolean; addEventListener?(t: string, l: () => void): void; removeEventListener?(t: string, l: () => void): void };
  const conn = (): ConnectionLike | undefined =>
    typeof navigator !== "undefined" ? (navigator as Navigator & { connection?: ConnectionLike }).connection : undefined;
  return {
    matches: () => reducedData.matches() || conn()?.saveData === true,
    subscribe(listener) {
      const offMedia = reducedData.subscribe(listener);
      const connection = conn();
      if (connection?.addEventListener) {
        connection.addEventListener("change", listener);
        return () => {
          offMedia();
          connection.removeEventListener?.("change", listener);
        };
      }
      return offMedia;
    },
  };
}

function windowHiddenFlag(): MediaFlag {
  return {
    matches: () => typeof document !== "undefined" && document.visibilityState === "hidden",
    subscribe(listener) {
      if (typeof document === "undefined") return () => undefined;
      document.addEventListener("visibilitychange", listener);
      return () => document.removeEventListener("visibilitychange", listener);
    },
  };
}

/** 앱이 켜진 채 움직이는 배경 첫 장 디코드·그리기가 응답 없이 멈출 때 빠져나갈 길로 전환하는 상한(ms, #6635). */
export const ANIMATED_FRAME_CONFIRM_TIMEOUT_MS = 5000;

export function browserConfirmAnimatedFrame(
  dataUrl: string,
  onPainted: () => void,
  onError: (reason?: "timeout" | "error") => void,
  timeoutMs: number = ANIMATED_FRAME_CONFIRM_TIMEOUT_MS
): () => void {
  if (typeof Image === "undefined") {
    onPainted();
    return () => undefined;
  }
  let settled = false;
  let raf1: number | null = null;
  let raf2: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const clearHandles = () => {
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (raf1 !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(raf1);
      raf1 = null;
    }
    if (raf2 !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(raf2);
      raf2 = null;
    }
  };
  const succeed = () => {
    if (settled) return;
    settled = true;
    clearHandles();
    onPainted();
  };
  const fail = (reason: "timeout" | "error" = "error") => {
    if (settled) return;
    settled = true;
    clearHandles();
    onError(reason);
  };
  const finish = () => {
    if (settled) return;
    if (typeof requestAnimationFrame !== "function") {
      succeed();
      return;
    }
    raf1 = requestAnimationFrame(() => {
      if (settled) return;
      raf2 = requestAnimationFrame(() => {
        succeed();
      });
    });
  };
  // 시간 초과는 문서가 보이는 동안만 센다: 숨은 탭은 requestAnimationFrame이 멈추므로, 숨으면 멈췄다가 보이면 남은 만큼 다시 센다.
  const isVisible = () => typeof document === "undefined" || document.visibilityState !== "hidden";
  let remaining = timeoutMs;
  let startedAt = 0;
  const failTimeout = () => {
    timer = null;
    fail("timeout");
  };
  const armTimer = () => {
    if (settled || timer !== null || !isVisible()) return;
    startedAt = Date.now();
    timer = setTimeout(failTimeout, Math.max(0, remaining));
  };
  const onVisibility = () => {
    if (settled) return;
    if (isVisible()) {
      armTimer();
    } else if (timer !== null) {
      clearTimeout(timer);
      timer = null;
      remaining -= Date.now() - startedAt;
    }
  };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
  armTimer();
  const img = new Image();
  img.decoding = "async";
  img.onload = () => {
    if (settled) return;
    if (typeof img.decode === "function") {
      void img.decode().then(finish, () => fail("error"));
    } else {
      finish();
    }
  };
  img.onerror = () => fail("error");
  img.src = dataUrl;
  return () => {
    settled = true;
    clearHandles();
    img.onload = null;
    img.onerror = null;
  };
}

const ROOT_ATTRIBUTES = ["style", "data-theme", "data-palette", "data-theme-ref", "data-signal"];

function browserDeps(): WallpaperRuntimeDeps {
  const root = document.documentElement;
  const store = wallpaperStore();
  return {
    root,
    macDesktop: isMacDesktop(),
    readVar: (name) => getComputedStyle(root).getPropertyValue(name),
    // 입어 보기 중에는 입어 본 모양을 읽는다(#6245). 모르는 id를 거두는 쓰기는 입어 보기 동안 저장 0건이어야 하므로 건너뛴다.
    appearance: { get: getEffectiveAppearance, subscribe: subscribeEffectiveAppearance },
    clearWallpaper: () => {
      if (!isTryOnActive()) updateAppearance({ wallpaper: undefined });
    },
    photo: {
      get: store.getView,
      subscribe: store.subscribe,
      ensureLoaded: () => void store.ensureLoaded(),
    },
    systemScheme: { get: systemScheme, subscribe: subscribeSystemScheme },
    reduceTransparency: mediaFlag("(prefers-reduced-transparency: reduce)"),
    increaseContrast: mediaFlag("(prefers-contrast: more)"),
    reduceMotion: mediaFlag("(prefers-reduced-motion: reduce)"),
    lowPower: lowPowerFlag(),
    windowHidden: windowHiddenFlag(),
    crashGuard: defaultWallpaperCrashGuard(),
    confirmAnimatedFrame: browserConfirmAnimatedFrame,
    observeRoot(listener) {
      if (typeof MutationObserver === "undefined") return () => undefined;
      const observer = new MutationObserver(() => listener());
      observer.observe(root, { attributes: true, attributeFilter: ROOT_ATTRIBUTES });
      return () => observer.disconnect();
    },
    onWake(listener) {
      if (typeof window === "undefined" || typeof document === "undefined") return () => undefined;
      window.addEventListener("focus", listener);
      document.addEventListener("visibilitychange", listener);
      return () => {
        window.removeEventListener("focus", listener);
        document.removeEventListener("visibilitychange", listener);
      };
    },
  };
}

let instance: WallpaperRuntime | null = null;

/** 앱의 런타임. 처음 부를 때 만든다(붙는 것은 `WallpaperLayer`다). */
export function wallpaperRuntime(): WallpaperRuntime {
  if (instance === null) instance = createWallpaperRuntime(browserDeps());
  return instance;
}

/**
 * 창이 배경화면이 보이는 폭(600px 이상)보다 좁은가. 좁으면 판이 창 자체라 바닥이 보이지 않는다(core `WALLPAPER_MIN_WINDOW_PX`).
 * 설정 행이 그 사실을 말하는 데 쓴다. 질의를 모르는 환경(시험)에서는 넓은 것으로 본다.
 */
export function useNarrowWindow(): boolean {
  return useSyncExternalStore(subscribeNarrow, narrowNow, () => false);
}

const NARROW_QUERY = `(width < ${WALLPAPER_MIN_WINDOW_PX}px)`;

function narrowNow(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(NARROW_QUERY).matches : false;
}

function subscribeNarrow(listener: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => undefined;
  const list = window.matchMedia(NARROW_QUERY);
  list.addEventListener("change", listener);
  return () => list.removeEventListener("change", listener);
}

/** 설정 화면이 읽는 계획. 셸이 떠 있는 동안에만 채워져 있다. */
export function useWallpaperPlan(): WallpaperPlan {
  const runtime = wallpaperRuntime();
  return useSyncExternalStore(runtime.subscribe, runtime.getPlan, runtime.getPlan);
}
