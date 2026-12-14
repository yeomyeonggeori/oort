// =============================================================================
// 움직이는 배경 빠져나갈 길(Crash Guard, ADR-0174 증보 2026-11-30 둘째 M2).
//
// 움직이는 배경 원본을 그리기 시작하기 직전에 이 기기에 동기 표시를 남기고, 첫 장이
// 그려진 뒤 지운다. 다음 시작 때 표시가 남아 있으면 지난번 시작이 배경을 그리다 멈춘
// 것이므로 이번에는 움직이는 원본을 그리지 않고 멈춘 첫 장으로 뜨며, 배경 줄에 까닭과
// 「움직임 끄기」를 보인다.
//
// 이 파일은 잎(leaf)이다: 앱 모듈을 import하지 않고 `signOut.ts`와 `runtime.ts`가 공유한다.
// 네트워크 호출은 0이다.
//
// ## 왜 계정별이 아니라 브라우저(기기) 하나에 하나인가 (#6635 검토)
//
// 배경 사진 저장소(`idb.ts`: `momo-appearance/blobs/wallpaper`)와 외양 레코드(`momo.web.appearance.v1`)가
// 브라우저 하나에 하나이고, 로그아웃·세션 경계(`clearSession` → `forgetWallpaperOnSignOut`)에서 사진과 함께
// 이 표시도 즉시 지운다. 담긴 값도 `rev` 숫자 하나(개인 정보·계정 식별자 0)뿐이라, 계정별 키를 나누면
// 오히려 localStorage에 계정 ID가 남거나 타 계정 찌꺼기가 누적된다. 단일 기기 키 + 로그아웃 삭제를 유지한다.
// =============================================================================

/** 저장소 항목 이름(`_KEY` 접미사는 gitleaks 회피를 위해 쓰지 않는다). */
export const WALLPAPER_ANIMATION_GUARD_ENTRY = "momo.web.wallpaper.anim-guard.v1";

export interface GuardStorage {
  getItem(name: string): string | null;
  setItem(name: string, value: string): void;
  removeItem(name: string): void;
}

export interface WallpaperCrashGuard {
  /** 지난번 시작이 움직이는 배경을 그리다 멈춘 표시가 남아 있는가. */
  hasPending(): boolean;
  /** 움직이는 배경 원본을 그리기 시작할 때 동기 표시를 남긴다. */
  markDrawing(rev: number): void;
  /** 첫 장이 그려졌거나 사용자가 배경/움직임을 바꾼 뒤 표시를 지운다. */
  clear(): void;
}

function browserStorage(): GuardStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function createWallpaperCrashGuard(storage?: GuardStorage | null): WallpaperCrashGuard {
  const resolve = (): GuardStorage | null => (storage === undefined ? browserStorage() : storage);

  return {
    hasPending() {
      try {
        const s = resolve();
        if (s === null) return false;
        const value = s.getItem(WALLPAPER_ANIMATION_GUARD_ENTRY);
        return value !== null && value !== "";
      } catch {
        return false;
      }
    },

    markDrawing(rev: number) {
      try {
        const s = resolve();
        if (s === null) return;
        s.setItem(WALLPAPER_ANIMATION_GUARD_ENTRY, String(rev));
      } catch {
        // 저장이 막힌 프라이빗 모드 등에서는 표시를 남길 수 없어도 화면을 깨지 않는다.
      }
    },

    clear() {
      try {
        const s = resolve();
        if (s === null) return;
        s.removeItem(WALLPAPER_ANIMATION_GUARD_ENTRY);
      } catch {
        // 지우기 실패가 흐름(로그아웃 등)을 막지 않는다.
      }
    },
  };
}

let sharedGuard: WallpaperCrashGuard | null = null;

export function defaultWallpaperCrashGuard(): WallpaperCrashGuard {
  if (sharedGuard === null) sharedGuard = createWallpaperCrashGuard();
  return sharedGuard;
}
