import { useSyncExternalStore } from "react";
import { IS_TAURI } from "@/lib/env";

// =============================================================================
// 「앱 받기」 창이 열려 있는가 (#8092). 여는 길은 둘이다.
//
//   단추    계정 메뉴 · AI › 내 도구. 주소는 그대로다.
//   주소    `#/get-app`. 창의 QR이 담는 길이다. 로그인 앞에는 라우터가 없어서 여기서 직접 읽는다. 열려 있는 동안 주소를 지우지 않는다:
//           폰이 메일을 보고 오는 사이 이 탭을 다시 읽어도 창이 남는다. 닫으면 있던 곳으로 돌아간다.
//
// 맥 앱에는 이 창이 없다.
// =============================================================================

const ADDRESS = "#/get-app";
const HOME = "#/";

let asked = false;
let opener: HTMLElement | null = null;
let cameFrom = HOME;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());

const isAddress = (hash: string) => hash === ADDRESS || hash === `${ADDRESS}/`;
const isOpen = () => !IS_TAURI && (asked || isAddress(window.location.hash));

/** QR과 「주소 복사」가 담는 주소. 이 웹의 주소와 길뿐이고, 지금 보던 곳은 싣지 않는다. */
export const getAppAddress = () => `${window.location.origin}/${ADDRESS}`;

/** `from`은 닫힐 때 초점이 돌아갈 자리다. */
export function openGetApp(from: HTMLElement | null): void {
  asked = true;
  opener = from;
  emit();
}

export function closeGetApp(): void {
  asked = false;
  // `replace`라서 방문 기록에 이 창이 남지 않고, 라우터도 돌아온 것을 듣는다.
  if (isAddress(window.location.hash)) window.location.replace(cameFrom);
  emit();
}

export const getAppOpener = () => opener;

function onHashChange(event: HashChangeEvent): void {
  if (isAddress(window.location.hash)) {
    const from = event.oldURL ? new URL(event.oldURL).hash : "";
    if (!isAddress(from)) cameFrom = from || HOME;
    if (!asked) opener = null;
  }
  emit();
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) window.addEventListener("hashchange", onHashChange);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener("hashchange", onHashChange);
  };
}

export const useGetAppOpen = (): boolean => useSyncExternalStore(subscribe, isOpen, () => false);
