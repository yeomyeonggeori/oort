import { CUSTOMIZE_MAP } from "@momo/core/design/customizeMap";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import clear from "@/assets/brand/app-icons/app-icon-clear.png?no-inline";
import clearBig from "@/assets/brand/app-icons/app-icon-clear-256.png?no-inline";
import dark from "@/assets/brand/app-icons/app-icon-dark.png?no-inline";
import darkBig from "@/assets/brand/app-icons/app-icon-dark-256.png?no-inline";
import light from "@/assets/brand/app-icons/app-icon-light.png?no-inline";
import lightBig from "@/assets/brand/app-icons/app-icon-light-256.png?no-inline";
import night from "@/assets/brand/app-icons/app-icon-night.png?no-inline";
import nightBig from "@/assets/brand/app-icons/app-icon-night-256.png?no-inline";
import ring from "@/assets/brand/app-icons/app-icon-ring.png?no-inline";
import ringBig from "@/assets/brand/app-icons/app-icon-ring-256.png?no-inline";
import ring2 from "@/assets/brand/app-icons/app-icon-ring2.png?no-inline";
import ring2Big from "@/assets/brand/app-icons/app-icon-ring2-256.png?no-inline";
import type { AppIconName } from "@/lib/tauriAppIcon";
import type { AppIcons } from "./appIconStore";

/** 앱에 든 아이콘(#8158). 그림은 `scripts/desktop/render_app_icons.sh`가 만든다: 고르는 줄의 것(`tile`)과 만들기 창의 큰 것(`big`). */
export const APP_ICON_NAMES = CUSTOMIZE_MAP.appIcon.shape.options;

export const APP_ICON_LOOK: Record<string, { tile: string; big: string; label: PlainMessageKey } | undefined> = {
  night: { tile: night, big: nightBig, label: "settings.appIcon.night" },
  light: { tile: light, big: lightBig, label: "settings.appIcon.light" },
  dark: { tile: dark, big: darkBig, label: "settings.appIcon.dark" },
  ring: { tile: ring, big: ringBig, label: "settings.appIcon.ring" },
  ring2: { tile: ring2, big: ring2Big, label: "settings.appIcon.ring2" },
  clear: { tile: clear, big: clearBig, label: "settings.appIcon.clear" },
} satisfies Record<AppIconName, { tile: string; big: string; label: PlainMessageKey }>;

/** 지금 입은 아이콘의 큰 그림. `null`: 무엇을 입었는지 아직 모른다. */
export const wornPicture = ({ worn, made }: AppIcons): string | null =>
  worn === null ? null : APP_ICON_LOOK[worn]?.big ?? made.find(({ id }) => id === worn)?.picture ?? null;
