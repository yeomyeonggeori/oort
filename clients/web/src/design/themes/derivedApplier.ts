import { effectiveScheme } from "@momo/core/design/themeResolve";
import { themeCacheKey } from "@momo/core/design/themeCache";
import { userThemeIdOf, type UserTheme } from "@momo/core/design/userTheme";
import {
  getAppearance,
  getEffectiveAppearance,
  getPreviewUserTheme,
  isTryOnActive,
  releaseUserTheme,
  systemScheme,
  themeModes,
} from "@/design/theme";
import { getUserTheme, refreshUserThemes } from "@/design/userThemes";
import { readThemeCache, writeThemeCache, type CacheStorage } from "@/design/themeCache";
import { registerGlassSourcesResolver } from "@/features/settings/appearance/desktopEffects";
import { DERIVE_ENGINE_VERSION, glassSourcesFor, lookVarsFor } from "./derived";

// =============================================================================
// 파생 테마를 루트에 꽂는 일 (ADR-0189 증보 3 D2, AP-1b #4188, 청사진 §5.2-i). **지연 청크**다.
//
// 첫 파티 3종은 정적 CSS가 색을 준다. 카탈로그(`catalog:`)·사용자(`user:`) 테마는 정적 CSS가 없어서 이 모듈이 파생
// 엔진의 변수를 `<html>`에 인라인으로 꽂는다(`root.style.setProperty`, CSSOM이라 CSP·프리플라이트의 `inline_style`에
// 걸리지 않는다). 스탬프(`data-palette="derived"`·`data-theme-ref`)는 외양 저장소(`theme.ts`)가 이미 찍는다.
//
// 하는 일 넷.
//   1. 변수를 꽂는다. 인라인이 스타일시트의 `:root[data-palette]` 규칙을 이기므로 **모든 역할을 빠짐없이** 꽂는
//      것이 계약이다(파생 변수 이름 집합 = 생성 팔레트 CSS의 이름 집합 + `--pane`, core `derive.test.ts`).
//   2. 테마를 바꾸거나 첫 파티로 돌아가면 **자기가 꽂은 변수를 전부 걷는다**(잔존 0). 걷을 이름은 꽂을 때 기록해
//      둔다: 부트 캐시 항목은 프라이빗 모드에서 못 쓸 수 있어 저장소 쪽 정리(`retireThemeCache`)만으로는 모자란다.
//   3. 부트 캐시(`momo.web.theme.cache.v1`)를 쓴다. 다음 부팅의 첫 페인트가 `theme-boot.js`로 이 변수를 먼저 꽂는다.
//      단일 모드 테마는 `mode`를 같이 쓴다(안 쓰면 부트와 런타임의 첫 프레임 `data-theme`가 어긋날 수 있다).
//   4. `meta theme-color`를 파생 바닥색으로 맞춘다(`applyTheme`가 첫 파티 색으로 되돌리는 쪽의 짝).
//   5. 엔진이 선 이 자리에서 데스크탑 유리(AP-3)에 카탈로그 테마의 색을 읽는 조회를 한 번 꽂는다(`registerGlassSourcesResolver`).
//      꽂기 전의 카탈로그 테마는 유리에게 「색을 아직 못 읽음」이라 그리지도 네이티브를 켜지도 않고 설정 행도 걷혀 있다.
//
// 메인 번들이 아는 것은 `applyDerived.ts`의 얇은 구독뿐이다: 저장된 테마가 파생 테마일 때만 이 청크를 싣는다.
// =============================================================================

/** 이 모듈이 만지는 문서의 최소한. 진짜 `document`가 구조적으로 만족한다. */
export interface DerivedDocument {
  documentElement: {
    style: { setProperty(name: string, value: string): unknown; removeProperty(name: string): unknown };
  };
  querySelectorAll(selector: string): Iterable<{
    getAttribute(name: string): string | null;
    setAttribute(name: string, value: string): void;
  }>;
}

export interface DerivedApplierOptions {
  doc?: DerivedDocument;
  storage?: CacheStorage | null;
}

const THEME_COLOR_SELECTOR = "meta[name='theme-color'][media]";

export function createDerivedApplier(options: DerivedApplierOptions = {}): { sync(): void } {
  // 유리는 지금 모양의 사이드바 띠까지 든 색을 읽는다(#6186): 띠 위 글자 보정이 띠 위 합성을 재야 한다.
  registerGlassSourcesResolver((ref, signal) => glassSourcesFor(ref, signal, getAppearance().overrides));
  /** 이 문서에 꽂아 둔 변수(이름 → 값). */
  const applied = new Map<string, string>();
  // 부트 스크립트가 캐시로 먼저 꽂은 변수도 걷을 수 있게 이름을 받아 둔다. 값은 비워 둔다(부트가 실제로 꽂았는지 모르므로, 다음
  // 동기화가 같은 값이어도 다시 꽂는다). 지금 결과에 없는 이름은 첫 동기화가 걷는다.
  for (const name of Object.keys(readThemeCache(options.storage)?.vars ?? {})) applied.set(name, "");
  /** 마지막으로 부트 캐시에 쓴 한 벌(키 · 변수 · 모드). 지운 변수도 다음 쓰기에 반영되게 값 전체로 견준다. */
  let written: string | null = null;
  /** 이 문서에 세운 내 테마의 마지막 기록(id → 테마). 다른 탭이 지웠을 때 바탕 · 강조색을 알고 물러서려고 둔다. */
  const seen = new Map<string, UserTheme>();
  const documentOf = () => options.doc ?? (typeof document === "undefined" ? null : document);

  function clear(): void {
    const style = documentOf()?.documentElement.style;
    if (style) for (const name of applied.keys()) style.removeProperty(name);
    applied.clear();
    // 저장소가 첫 파티로 돌아가며 캐시를 걷는다: 같은 파생 테마로 다시 오면 캐시를 다시 써야 한다.
    written = null;
  }

  /** 지금 저장소(또는 입어 보기)의 외양 한 벌을 문서에 맞춘다. 파생 테마가 아니면 자기가 꽂은 변수를 걷는다. */
  function sync(): void {
    const doc = documentOf();
    if (!doc) return;
    const state = getEffectiveAppearance();
    const previewing = isTryOnActive();
    // 고른 내 테마가 목록에 없다(다른 탭이 지웠다, 없어진 참조로 열었다): 고른 칸이 빈 채 기본 색으로 서 있지 않게 유효한 테마로
    // 푼다(외양 저장소의 규칙). 입어 보기 중인 메모리 전용 테마는 목록에 없으므로 풀지 않는다(#6245).
    const userId = userThemeIdOf(state.theme);
    if (userId !== null) {
      const previewTheme = getPreviewUserTheme(userId);
      if (!previewTheme) {
        let current = getUserTheme(userId);
        if (!current && refreshUserThemes()) current = getUserTheme(userId);
        if (!current) {
          const released = releaseUserTheme(userId, seen.get(userId) ?? null);
          // 잠금 없이 바로 풀렸으면 풀린 테마로 다시 맞춘다. 잠금을 기다리면 그동안 꽂아 둔 변수를 그대로 두고(기본 색이 번쩍이지 않게),
          // 풀린 쓰기가 외양 구독으로 이 동기화를 다시 부른다. 끝내 풀리지 않았으면 꽂아 둔 변수만 걷는다(기본 색으로 선다).
          if (getEffectiveAppearance().theme !== state.theme) return sync();
          void released.then(() => {
            if (getEffectiveAppearance().theme === state.theme) clear();
          });
          return;
        }
        seen.set(userId, current);
      }
    }
    // 지금 화면의 모드: 한 모드에만 깐 사이드바 띠(#6186)는 그 모드에서만 꽂는다(시스템 모드가 바뀌면 다시 부른다).
    const modes = themeModes(state.theme);
    const shownMode = effectiveScheme(state.scheme, modes) ?? systemScheme();
    const out = lookVarsFor(state, shownMode);
    if (!out) return clear();

    const { style } = doc.documentElement;
    for (const name of [...applied.keys()]) {
      if (!(name in out.vars)) {
        style.removeProperty(name);
        applied.delete(name);
      }
    }
    for (const [name, value] of Object.entries(out.vars)) {
      if (applied.get(name) === value) continue;
      style.setProperty(name, value);
      applied.set(name, value);
    }

    // 브라우저 크롬: 고정이면 두 줄 모두 그 모드의 바닥색, 시스템이면 줄마다 자기 모드의 바닥색이다.
    const pinned = out.pinned ?? effectiveScheme(state.scheme, modes);
    for (const meta of doc.querySelectorAll(THEME_COLOR_SELECTOR)) {
      const line = (meta.getAttribute("media") ?? "").includes("dark") ? "dark" : "light";
      const color = out.canvas[pinned ?? line];
      if (color !== undefined) meta.setAttribute("content", color);
    }

    // 첫 파티 위의 띠와 입어 보기 임시 표시는 부트 캐시에 쓰지 않는다(입어 보기는 저장 0건, #6245).
    if (!previewing && out.cacheVars && Object.keys(out.cacheVars).length > 0) {
      const entry = {
        key: themeCacheKey(DERIVE_ENGINE_VERSION, state),
        vars: out.cacheVars,
        ...(out.pinned ? { mode: out.pinned } : {}),
      };
      const next = JSON.stringify(entry);
      if (next !== written && writeThemeCache(entry, options.storage)) written = next;
    } else {
      written = null;
    }
  }

  return { sync };
}
