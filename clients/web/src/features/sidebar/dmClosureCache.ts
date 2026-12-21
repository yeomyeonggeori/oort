import { FIRST_SLOT, slotScopedName } from "@momo/core/lib/accountSet";
import { getCurrentSlot } from "@/lib/session";
import {
  DM_CLOSURE_CACHE_KEY,
  DM_CLOSURE_MIGRATED_KEY,
  parseDmClosureCache,
  type DmClosureCache,
  type MigrationStorage,
} from "./dmClosureModel";

// =============================================================================
// DM 보임 첫 페인트 캐시의 칸별 저장소 (ADR-0227 D5 · I-4 · #6368).
// 첫 칸은 `DM_CLOSURE_CACHE_KEY` 그대로이고 둘째 칸부터 `.slotN`이 붙는다.
// =============================================================================

export function dmClosureCacheKey(slot: number = getCurrentSlot()): string {
  return slotScopedName(DM_CLOSURE_CACHE_KEY, slot);
}

export function dmClosureMigratedKey(slot: number = getCurrentSlot()): string {
  return slotScopedName(DM_CLOSURE_MIGRATED_KEY, slot);
}

/** `migrateDmLedger`가 읽고 쓰는 이전 완료 표지를 칸별로 나눈다(첫 칸은 옛 열쇠 그대로). */
export function dmMigrationStorage(slot: number = getCurrentSlot()): MigrationStorage | null {
  try {
    if (typeof localStorage === "undefined") return null;
  } catch {
    return null;
  }
  const mapKey = (key: string) => (key === DM_CLOSURE_MIGRATED_KEY ? dmClosureMigratedKey(slot) : slotScopedName(key, slot));
  return {
    getItem: (key) => {
      try {
        return localStorage.getItem(mapKey(key));
      } catch {
        return null;
      }
    },
    setItem: (key, value) => {
      try {
        localStorage.setItem(mapKey(key), value);
      } catch {
        // 저장소 거부: 이 세션에서만 한 번 시도한다.
      }
    },
  };
}

export function readDmClosureCache(
  workspaceId: string,
  slot: number = getCurrentSlot()
): DmClosureCache | null {
  try {
    return parseDmClosureCache(
      typeof localStorage === "undefined" ? null : localStorage.getItem(dmClosureCacheKey(slot)),
      workspaceId
    );
  } catch {
    return null;
  }
}

export function writeDmClosureCache(
  workspaceId: string,
  cache: DmClosureCache,
  slot: number = getCurrentSlot()
): void {
  try {
    if (typeof localStorage === "undefined") return;
    const key = dmClosureCacheKey(slot);
    let all: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? "{}");
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        all = parsed as Record<string, unknown>;
      }
    } catch {
      all = {};
    }
    all[workspaceId.toLowerCase()] = cache;
    localStorage.setItem(key, JSON.stringify(all));
  } catch {
    // 저장소 거부: 첫 페인트가 투영을 기다릴 뿐이다.
  }
}

export function forgetDmClosureCache(
  slot: number,
  workspaceId: string | null
): void {
  try {
    if (typeof localStorage === "undefined") return;
    const key = dmClosureCacheKey(slot);
    const migratedKey = dmClosureMigratedKey(slot);
    if (slot !== FIRST_SLOT) {
      localStorage.removeItem(key);
      localStorage.removeItem(migratedKey);
      return;
    }
    if (!workspaceId) {
      localStorage.removeItem(key);
      localStorage.removeItem(migratedKey);
      return;
    }
    const raw = localStorage.getItem(key);
    if (raw) {
      const entries = JSON.parse(raw);
      if (entries && typeof entries === "object" && !Array.isArray(entries)) {
        for (const workspace of Object.keys(entries)) {
          if (workspace.toLowerCase() !== workspaceId.toLowerCase()) continue;
          delete entries[workspace];
        }
        if (Object.keys(entries).length > 0) localStorage.setItem(key, JSON.stringify(entries));
        else localStorage.removeItem(key);
      }
    }
    const migratedRaw = localStorage.getItem(migratedKey);
    if (migratedRaw) {
      const parsed: unknown = JSON.parse(migratedRaw);
      if (Array.isArray(parsed)) {
        const rest = parsed.filter(
          (value): value is string => typeof value === "string" && value.toLowerCase() !== workspaceId.toLowerCase()
        );
        if (rest.length > 0) localStorage.setItem(migratedKey, JSON.stringify(rest));
        else localStorage.removeItem(migratedKey);
      }
    }
  } catch {
    // 못 읽는 캐시는 비울 대상을 특정할 수 없다.
  }
}
