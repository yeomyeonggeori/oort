import {
  THEME_ATTRIBUTE,
  subscribeEffectiveAppearance,
  subscribeSystemScheme,
  systemScheme,
} from "@/design/theme";
import { setComettoScheme } from "./comettoScheme";

/**
 * 코메토의 판을 지금 테마에 잇는다 (#8179). 앱이 뜰 때 한 번 부르고, 문서와 수명이 같아 해제하지 않는다.
 * 루트의 `data-theme`이 먼저다: 한 가지 모드뿐인 테마와 입어 보기도 거기에 찍힌다. 없으면 시스템을 따른다.
 */
export function initComettoScheme(): () => void {
  const sync = () => {
    const stamped = document.documentElement.getAttribute(THEME_ATTRIBUTE);
    setComettoScheme(stamped === "light" || stamped === "dark" ? stamped : systemScheme());
  };
  sync();
  const offAppearance = subscribeEffectiveAppearance(sync);
  const offSystem = subscribeSystemScheme(sync);
  return () => {
    offAppearance();
    offSystem();
    setComettoScheme(null);
  };
}
