import { slotScopedName } from "@momo/core/lib/accountSet";
import { getCurrentSlot } from "@/lib/session";

export const DEVICE_LINK_LIVE_KEY = "momo.web.deviceLinkLive.v1";

export interface DeviceLinkLiveRecord {
  id: string;
  expiresAt: number;
  deepLink?: string;
  sas?: string;
  confirmed?: boolean;
}

export function deviceLinkLiveKey(slot: number = getCurrentSlot()): string {
  return slotScopedName(DEVICE_LINK_LIVE_KEY, slot);
}

export function readDeviceLinkLive(slot: number = getCurrentSlot()): DeviceLinkLiveRecord | null {
  try {
    const raw = sessionStorage.getItem(deviceLinkLiveKey(slot));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as DeviceLinkLiveRecord;
    if (typeof parsed.id !== "string" || typeof parsed.expiresAt !== "number") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function writeDeviceLinkLive(
  record: DeviceLinkLiveRecord | null,
  slot: number = getCurrentSlot()
): void {
  try {
    const key = deviceLinkLiveKey(slot);
    if (!record) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify(record));
  } catch {
    // Private mode.
  }
}

export function forgetDeviceLinkLive(slot: number): void {
  writeDeviceLinkLive(null, slot);
}
