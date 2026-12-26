// The app icon on this Mac (#8158, ADR-0240 D5): the web half of `src/app_icon.rs`. A part of the shell bridge
// (`tauri.ts`) that is loaded with the screens that need it.

import type { CUSTOMIZE_MAP } from "@momo/core/design/customizeMap";
import { invoke, isMacDesktop } from "./tauri";

/** The icons the shell carries, by name. */
export type AppIconName = (typeof CUSTOMIZE_MAP)["appIcon"]["shape"]["options"][number];

/** An icon made on this Mac, and its small picture as a `data:` address. */
export interface MadeAppIcon {
  /** The id of the picture it was made of: the attachment's. */
  id: string;
  picture: string;
}

/** `null`: not the macOS shell, or it refused. The icon is what it was. */
async function ask<T>(command: string, args?: Record<string, unknown>): Promise<T | null> {
  if (!isMacDesktop()) return null;
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    console.warn(`[momo] ${command} failed`, error);
    return null;
  }
}

// Each of these answers with the icon the app wears then: a carried one's name, or a made one's id.

export const readAppIcon = () => ask<string>("app_icon_read");

/** Wear `icon` now and remember it on this Mac. */
export const setAppIcon = (icon: string) => ask<string>("app_icon_set", { icon });

/** Back to the icon worn before this one. */
export const undoAppIcon = () => ask<string>("app_icon_undo");

/** Make an icon of a PNG (base64), keep it on this Mac and wear it. */
export const addAppIcon = (id: string, picture: string) => ask<string>("app_icon_add", { id, picture });

/** The icons made on this Mac, oldest first. */
export const listMadeAppIcons = async () => (await ask<MadeAppIcon[]>("app_icon_made")) ?? [];
