import {
  resolveWallpaperMotion,
  type WallpaperMotionDecision,
} from "@momo/core/design/animatedWallpaper";
import type { WallpaperRef } from "@momo/core/design/appearance";
import { MODES, type Mode } from "@momo/core/design/themes";
import {
  WALLPAPER_NON_TEXT_ROLES,
  WALLPAPER_TEXT_ROLES,
  WALLPAPER_PRESETS,
  WALLPAPER_SOLIDS,
  isKnownWallpaper,
  resolveWallpaper,
  wallpaperTreatment,
  wallpaperVars,
  type PresetId,
  type SolidId,
  type WallpaperDecision,
  type WallpaperTreatment,
} from "@momo/core/design/wallpaper";
import { ANIMATED_WALLPAPER_OPEN } from "./animatedFlag";
import { WALLPAPER_BEHIND_CONVERSATION_ROW_OPEN } from "./conversationRow";
import type { DomTokens } from "./domTokens";
import type { PhotoView } from "./store";

// =============================================================================
// 지금 무엇을 어떻게 깔 것인가: 입력 → 계획 (ADR-0189 증보 3 D4, AP-4 #4191).
//
// 순수 함수다. 입력은 고른 것(참조), 지금 모드, 화면에서 읽은 테마 색, 시스템 접근성 두 가지, 사진 상태이고,
// 출력은 「깔아도 되는가와 이유」·루트에 꽂을 변수·배경 요소에 칠할 값이다. DOM을 만지는 일은 `runtime.ts`가 하고,
// 이 파일은 그 판단이 맞는지를 DOM 없이 잰다.
// =============================================================================

/** 배경 요소(`[data-wallpaper-layer]`)에 CSSOM으로 칠할 두 값. 사진의 `backgroundImage`는 약 2MB 문자열이다. */
export interface LayerPaint {
  backgroundColor: string;
  backgroundImage: string;
  /** 같은 그림이면 같은 키다. 큰 문자열을 비교하지 않고 다시 칠할지를 가린다. */
  key: string;
  /** 실제로 움직이는 원본 바이트(`data:image/gif` · `data:image/webp`)를 가리키고 있는가. */
  animated?: boolean;
}

export interface WallpaperPlan {
  ref: WallpaperRef | undefined;
  mode: Mode;
  /** 화면에서 테마의 색을 읽었는가. 못 읽었으면 대비를 보장할 수 없어 깔지 않는다. */
  resolved: boolean;
  /** 지금 모드의 처리 결과. 색을 못 읽었으면 `null`. */
  treatment: WallpaperTreatment | null;
  paneTreatment: WallpaperTreatment | null;
  paneLockedOnMac: boolean;
  behindConversation: boolean;
  hasBand: boolean;
  decision: WallpaperDecision;
  /** 루트에 꽂을 변수(두 모드). 깔 때만 쓰인다. */
  vars: Readonly<Record<string, string>>;
  /** 깔 때 배경 요소(사이드바 뒤 · 창 바닥)에 칠할 값. 움직일 때만 원본, 멈추면 첫 장. 깔지 않으면 `null`. */
  paint: LayerPaint | null;
  /** 대화 판 뒤 등 항상 멈춰 있어야 하는 자리에 칠할 값(움직이는 원본 0). 깔지 않으면 `null`. */
  stillPaint: LayerPaint | null;
  /** 고른 배경이 움직이는 원본을 가진 그림인가(타일 움직임 표식용). */
  isAnimatedPhoto: boolean;
  /** 움직이는 배경의 재생/멈춤 판정. */
  motion: WallpaperMotionDecision;
  /** 사람 스위치 「배경 움직이기」의 저장 값(기본 켜짐). */
  animateWallpaper: boolean;
  /** 시스템 「동작 줄이기」 상태. */
  reduceMotion: boolean;
  /** 웹뷰가 알려 준 저전력 상태. */
  lowPower: boolean;
  /** 지난번 시작의 움직이는 배경 그리기 표시가 남아 빠져나갈 길이 켜진 상태. */
  crashGuardTripped: boolean;
}

export function conversationWallpaperPaint(plan: WallpaperPlan, narrow: boolean): LayerPaint | null {
  // ADR-0174 증보 둘째 M4: 대화 글 바로 뒤에서는 움직이지 않고 멈춘 첫 장만 그린다.
  return plan.behindConversation && !narrow ? (plan.stillPaint ?? plan.paint) : null;
}

export interface PlanInput {
  ref: WallpaperRef | undefined;
  mode: Mode;
  dom: DomTokens | null;
  reduceTransparency: boolean;
  increaseContrast: boolean;
  photo: PhotoView;
  macDesktop?: boolean;
  animateWallpaper?: boolean;
  reduceMotion?: boolean;
  lowPower?: boolean;
  windowHidden?: boolean;
  crashGuardTripped?: boolean;
  animatedOpen?: boolean;
}

export const EMPTY_PLAN: WallpaperPlan = {
  ref: undefined,
  mode: "light",
  resolved: false,
  treatment: null,
  paneTreatment: null,
  paneLockedOnMac: false,
  behindConversation: false,
  hasBand: false,
  decision: { live: false, reason: null },
  vars: {},
  paint: null,
  stillPaint: null,
  isAnimatedPhoto: false,
  motion: { play: false, stopReason: null },
  animateWallpaper: true,
  reduceMotion: false,
  lowPower: false,
  crashGuardTripped: false,
};

function paintOf(ref: WallpaperRef, photo: PhotoView, playAnimated: boolean): LayerPaint | null {
  if (ref.kind === "solid") {
    const entry = WALLPAPER_SOLIDS[ref.id as SolidId];
    return { backgroundColor: entry.hex, backgroundImage: "none", key: `solid:${ref.id}` };
  }
  if (ref.kind === "preset") {
    const entry = WALLPAPER_PRESETS[ref.id as PresetId];
    return { backgroundColor: entry.fallback, backgroundImage: entry.gradient, key: `preset:${ref.id}` };
  }
  if (photo.status !== "ready") return null;
  if (playAnimated && photo.animatedDataUrl) {
    return {
      backgroundColor: "",
      backgroundImage: `url("${photo.animatedDataUrl}")`,
      key: `image-anim:${photo.rev}`,
      animated: true,
    };
  }
  // 사진 밑에 깔 색은 CSS가 바닥색으로 준다(비워 둔다): 디코드가 끝나기 전 한 프레임이 바닥과 같다.
  return { backgroundColor: "", backgroundImage: `url("${photo.dataUrl}")`, key: `image:${photo.rev}` };
}

export function planWallpaper(input: PlanInput): WallpaperPlan {
  const treatments: Partial<Record<Mode, WallpaperTreatment>> = {};
  if (input.dom !== null) {
    for (const mode of MODES) treatments[mode] = wallpaperTreatment(input.dom.byMode[mode], mode);
  }
  const treatment = treatments[input.mode] ?? null;
  const known = isKnownWallpaper(input.ref);
  const decision = resolveWallpaper({
    ref: input.ref,
    verdict: treatment?.verdict ?? null,
    reduceTransparency: input.reduceTransparency,
    increaseContrast: input.increaseContrast,
    photoReady: input.photo.status === "ready",
  });
  const pane = input.dom?.pane?.[input.mode === "light" ? 0 : 1];
  const paneTreatment = input.dom && pane && known
    ? wallpaperTreatment(input.dom.byMode[input.mode], input.mode, pane)
    : null;
  const behindConversation = WALLPAPER_BEHIND_CONVERSATION_ROW_OPEN && decision.live && !input.macDesktop && paneTreatment !== null
    && paneTreatment.verdict !== "unavailable" && input.ref?.behindConversation === true;
  const live = decision.live && known && input.ref !== undefined;
  const vars = live ? wallpaperVars(treatments) : {};
  if (behindConversation && paneTreatment) {
    vars["--conversation-scrim"] = paneTreatment.scrim;
    for (const role of [...WALLPAPER_TEXT_ROLES, ...WALLPAPER_NON_TEXT_ROLES]) {
      vars[`--conversation-${role}`] = paneTreatment.roles[role];
    }
  }
  const featureOpen = input.animatedOpen ?? ANIMATED_WALLPAPER_OPEN;
  const hasAnimatedOriginal =
    featureOpen &&
    input.ref?.kind === "image" &&
    input.photo.status === "ready" &&
    typeof input.photo.animatedDataUrl === "string" &&
    input.photo.animatedDataUrl.length > 0;
  const animateWallpaper = input.animateWallpaper ?? true;
  const reduceMotion = input.reduceMotion ?? false;
  const lowPower = input.lowPower ?? false;
  const windowHidden = input.windowHidden ?? false;
  const crashGuardTripped = input.crashGuardTripped ?? false;
  const motion = resolveWallpaperMotion({
    featureOpen,
    hasAnimatedOriginal,
    crashGuardTripped,
    reduceMotion,
    animateWallpaper,
    lowPower,
    windowHidden,
  });
  const stillPaint = live && input.ref !== undefined ? paintOf(input.ref, input.photo, false) : null;
  const paint = live && input.ref !== undefined ? paintOf(input.ref, input.photo, motion.play) : null;
  return {
    ref: input.ref,
    mode: input.mode,
    resolved: input.dom !== null,
    treatment,
    paneTreatment,
    paneLockedOnMac: input.macDesktop === true,
    behindConversation,
    hasBand: input.dom?.hasBand ?? false,
    decision,
    vars,
    paint,
    stillPaint,
    isAnimatedPhoto: hasAnimatedOriginal,
    motion,
    animateWallpaper,
    reduceMotion,
    lowPower,
    crashGuardTripped,
  };
}
