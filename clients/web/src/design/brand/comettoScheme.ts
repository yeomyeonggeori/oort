import { useSyncExternalStore } from "react";
import type { ComettoScheme } from "./comettoArt";

// 코메토를 밝은 판으로 그릴지 어두운 판으로 그릴지 (#8179). 두 판을 다 그리고 한 장을 숨기면 둘 다 내려받으므로 한
// 장만 고른다.
//
// 값은 앱이 뜰 때 `initComettoScheme`이 테마 저장소에서 이어 준다. 이 파일이 테마 저장소를 직접 부르지 않는 것은
// 얼굴이 대화 줄마다 서기 때문이다: 얼굴 하나를 그리는 자리마다 테마 엔진 전체가 딸려 온다. 이어지기 전에는 부트
// 스크립트가 루트에 찍어 둔 값을 읽는다.

let connected: ComettoScheme | null = null;
const listeners = new Set<() => void>();

export function setComettoScheme(next: ComettoScheme | null): void {
  if (connected === next) return;
  connected = next;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function read(): ComettoScheme {
  return connected ?? (document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light");
}

export function useComettoScheme(): ComettoScheme {
  return useSyncExternalStore(subscribe, read, () => "light");
}
