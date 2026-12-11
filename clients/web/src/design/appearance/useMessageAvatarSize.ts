import { useSyncExternalStore } from "react";
import { ROOT_ATTRIBUTES } from "@momo/core/design/appearance";
import { DEFAULT_DENSITY_ID, DENSITY, DENSITY_IDS, type DensityId } from "@momo/core/design/density";

// 대화 줄 아바타의 실제 한 변(px) — 대화 밀도의 아바타 크기 클래스가 지금 그리는 값 (#6826).
//
// `density.css`는 루트 속성 `data-density` 하나로 `--spacing-message-avatar`를 28 · 32 · 36으로 고른다. 이 훅은
// **같은 속성**을 읽어 코어 `DENSITY` 표에서 같은 값을 꺼낸다 — CSS가 그리는 크기와 판정에 쓰는 크기가 한 출처다.
// 기본 신원(코메토)의 얼굴이 이 값으로 배지(32 이상)와 작은 마크(미만)로 갈린다.
//
// 외양 저장소(`@/design/theme`)를 끌어오지 않는 이유: 그 모듈은 테마 CSS를 `import.meta.glob`으로 싣는다. 대화 줄은
// 움직임 하네스(`panelMotion.test.ts`)처럼 Vite 밖에서 묶이는 곳에도 실리므로, 루트 속성만 본다. 속성이 바뀌면
// 관찰자 하나가 모든 줄에 알린다.

const listeners = new Set<() => void>();
let observer: MutationObserver | null = null;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (observer === null && typeof MutationObserver !== "undefined" && typeof document !== "undefined") {
    observer = new MutationObserver(() => {
      for (const notify of listeners) notify();
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: [ROOT_ATTRIBUTES.density] });
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && observer !== null) {
      observer.disconnect();
      observer = null;
    }
  };
}

function isDensityId(value: string | null): value is DensityId {
  return value !== null && (DENSITY_IDS as readonly string[]).includes(value);
}

/** 루트 속성이 말하는 밀도. 없거나 모르는 값이면 기본 단계다 — `density.css`도 그때 기본(`@theme`) 값을 쓴다. */
export function currentDensityId(): DensityId {
  if (typeof document === "undefined") return DEFAULT_DENSITY_ID;
  const value = document.documentElement.getAttribute(ROOT_ATTRIBUTES.density);
  return isDensityId(value) ? value : DEFAULT_DENSITY_ID;
}

export function useMessageAvatarSize(): number {
  const id = useSyncExternalStore(subscribe, currentDensityId, () => DEFAULT_DENSITY_ID);
  return DENSITY[id].messageAvatar;
}
