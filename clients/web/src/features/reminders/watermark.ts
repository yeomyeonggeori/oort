import { FIRST_SLOT, slotScopedName } from "@momo/core/lib/accountSet";
import { getCurrentSlot } from "@/lib/session";

// =============================================================================
// Per-account, per-workspace last-check watermark for reminder due arrival (A-41 · ADR-0227 D5).
//
// localStorage, `momo.web.*` key (slot 1 unchanged, slots 2..9 suffixed `.slotN`).
// A missing key is the first look: the due planner treats that as "notify nothing, badge the backlog".
// =============================================================================

export const REMINDER_WATERMARK_STORAGE_KEY = "momo.web.reminders.watermark.v1";

export function reminderWatermarkKey(slot: number = getCurrentSlot()): string {
  return slotScopedName(REMINDER_WATERMARK_STORAGE_KEY, slot);
}

interface WatermarkStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

function browserStorage(): WatermarkStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function parseMap(raw: string | null): Record<string, number> {
  if (raw === null || raw.trim() === "") return {};
  try {
    const value: unknown = JSON.parse(raw);
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return {};
    }
    const next: Record<string, number> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (typeof entry === "number" && Number.isFinite(entry)) next[key] = entry;
    }
    return next;
  } catch {
    return {};
  }
}

export function readReminderWatermark(
  workspaceId: string,
  storage: WatermarkStorage | null = browserStorage(),
  slot: number = getCurrentSlot()
): number | null {
  try {
    const value = parseMap(storage?.getItem(reminderWatermarkKey(slot)) ?? null)[
      workspaceId
    ];
    return value === undefined ? null : value;
  } catch {
    return null;
  }
}

export function writeReminderWatermark(
  workspaceId: string,
  atMs: number,
  storage: WatermarkStorage | null = browserStorage(),
  slot: number = getCurrentSlot()
): void {
  if (storage === null) return;
  try {
    const key = reminderWatermarkKey(slot);
    const current = parseMap(storage.getItem(key));
    current[workspaceId] = atMs;
    storage.setItem(key, JSON.stringify(current));
  } catch {
    // Storage denial only narrows persistence to this tab.
  }
}

export function forgetReminderWatermark(
  slot: number,
  workspaceId: string | null,
  storage: WatermarkStorage | null = browserStorage()
): void {
  if (storage === null) return;
  try {
    const key = reminderWatermarkKey(slot);
    if (slot !== FIRST_SLOT) {
      storage.removeItem?.(key);
      return;
    }
    if (!workspaceId) return;
    const raw = storage.getItem(key);
    if (!raw) return;
    const entries = JSON.parse(raw);
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) return;
    for (const workspace of Object.keys(entries)) {
      if (workspace.toLowerCase() !== workspaceId.toLowerCase()) continue;
      delete entries[workspace];
    }
    if (Object.keys(entries).length > 0) storage.setItem(key, JSON.stringify(entries));
    else storage.removeItem?.(key);
  } catch {
    // Unreadable watermark map cannot identify which workspace to remove.
  }
}
