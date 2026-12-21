import {
  COMMAND_USAGE_STORAGE_KEY,
  EMPTY_COMMAND_USAGE,
  parseCommandUsage,
  serializeCommandUsage,
  type CommandUsage,
} from "@momo/core/features/commands/usage";
import { slotScopedName } from "@momo/core/lib/accountSet";
import { getCurrentSlot } from "@/lib/session";

// =============================================================================
// ⌘K 최근 명령 사용 기록의 칸별 저장소 (ADR-0227 D5 · I-4 · #6368).
// 첫 칸은 앞 판의 열쇠(`COMMAND_USAGE_STORAGE_KEY`) 그대로이고, 둘째 칸부터 `.slotN`이 붙는다.
// 계정이 이 기기에서 지워질 때 그 칸의 기록만 지워진다.
// =============================================================================

export function commandUsageKey(slot: number = getCurrentSlot()): string {
  return slotScopedName(COMMAND_USAGE_STORAGE_KEY, slot);
}

/** 저장이 막힌 환경에서는 조용히 빈 기록을 돌려준다. */
export function readCommandUsage(slot: number = getCurrentSlot()): CommandUsage {
  try {
    if (typeof localStorage === "undefined") return EMPTY_COMMAND_USAGE;
    return parseCommandUsage(localStorage.getItem(commandUsageKey(slot)));
  } catch {
    return EMPTY_COMMAND_USAGE;
  }
}

export function writeCommandUsage(usage: CommandUsage, slot: number = getCurrentSlot()): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(commandUsageKey(slot), serializeCommandUsage(usage));
  } catch {
    // 저장이 막힌 창에서는 랭킹 없이 레지스트리 기본 순서로 그린다.
  }
}

export function forgetCommandUsage(slot: number): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.removeItem(commandUsageKey(slot));
  } catch {
    // 저장소가 없으면 지울 것도 없다.
  }
}
