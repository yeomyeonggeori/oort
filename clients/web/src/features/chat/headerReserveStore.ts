import { FIRST_SLOT, slotScopedName } from "@momo/core/lib/accountSet";
import { getCurrentSlot } from "@/lib/session";

// =============================================================================
// 대화 머리 예약 힌트 저장소 (#6644, ADR-0227 D5 칸별 격리).
//
// 들머리(`/`) 첫 진입이나 채널 전환에서 채널 목록 · 허들 상태 응답이 오기 전에
// 머리 오른쪽 단추 묶음의 자리를 미리 잡기 위해, 이 기기가 마지막으로 확인한
//   1) `/` 첫 방의 종류 (`channel` | `dm` | `group-dm` | `empty`)
//   2) 이 서버의 허들 사용 여부 (`available` | `unconfigured`)
// 를 새 서버 요청 없이 동기적으로 읽는다.
//
// - 첫 칸은 기본 열쇠 그대로, 둘째 칸부터 `.slotN`으로 분리한다.
// - 저장소 접근이 거부되거나 값이 망가지면 조용히 `null`로 돌려 기본 동작을 지킨다.
// =============================================================================

export const HEADER_RESERVE_STORAGE_KEY = "oort.headerReserve.v1";

export type HeaderReserveRoomKind = "channel" | "dm" | "group-dm" | "empty";
export type HeaderHuddleAvailability = "available" | "unconfigured";

export interface HeaderReserveHint {
  roomKind?: HeaderReserveRoomKind;
  huddle?: HeaderHuddleAvailability;
}

const VALID_ROOM_KINDS: ReadonlySet<string> = new Set<HeaderReserveRoomKind>([
  "channel",
  "dm",
  "group-dm",
  "empty",
]);

const VALID_HUDDLE_STATES: ReadonlySet<string> = new Set<HeaderHuddleAvailability>([
  "available",
  "unconfigured",
]);

export function headerReserveStorageKey(slot: number = getCurrentSlot()): string {
  return slotScopedName(HEADER_RESERVE_STORAGE_KEY, slot);
}

function readAllEntries(slot: number): Record<string, HeaderReserveHint> {
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(headerReserveStorageKey(slot));
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, HeaderReserveHint> = {};
    for (const [ws, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const record = value as Record<string, unknown>;
      const hint: HeaderReserveHint = {};
      if (typeof record.roomKind === "string" && VALID_ROOM_KINDS.has(record.roomKind)) {
        hint.roomKind = record.roomKind as HeaderReserveRoomKind;
      }
      if (typeof record.huddle === "string" && VALID_HUDDLE_STATES.has(record.huddle)) {
        hint.huddle = record.huddle as HeaderHuddleAvailability;
      }
      if (hint.roomKind !== undefined || hint.huddle !== undefined) {
        out[ws.toLowerCase()] = hint;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeEntry(
  workspaceId: string,
  patch: HeaderReserveHint,
  slot: number
): void {
  try {
    if (typeof localStorage === "undefined" || !workspaceId) return;
    const key = headerReserveStorageKey(slot);
    const all = readAllEntries(slot);
    const wsKey = workspaceId.toLowerCase();
    const prev = all[wsKey] ?? {};
    const next: HeaderReserveHint = { ...prev, ...patch };
    if (prev.roomKind === next.roomKind && prev.huddle === next.huddle) return;
    all[wsKey] = next;
    localStorage.setItem(key, JSON.stringify(all));
  } catch {
    // 저장소 거부: 이 세션에서만 예약 힌트 없이 진행한다.
  }
}

export function readHeaderRoomKindHint(
  workspaceId: string,
  slot: number = getCurrentSlot()
): HeaderReserveRoomKind | null {
  if (!workspaceId) return null;
  return readAllEntries(slot)[workspaceId.toLowerCase()]?.roomKind ?? null;
}

export function writeHeaderRoomKindHint(
  workspaceId: string,
  roomKind: HeaderReserveRoomKind,
  slot: number = getCurrentSlot()
): void {
  writeEntry(workspaceId, { roomKind }, slot);
}

export function readHeaderHuddleHint(
  workspaceId: string,
  slot: number = getCurrentSlot()
): HeaderHuddleAvailability | null {
  if (!workspaceId) return null;
  return readAllEntries(slot)[workspaceId.toLowerCase()]?.huddle ?? null;
}

export function writeHeaderHuddleHint(
  workspaceId: string,
  huddle: HeaderHuddleAvailability,
  slot: number = getCurrentSlot()
): void {
  writeEntry(workspaceId, { huddle }, slot);
}

export function forgetHeaderReserveHints(
  slot: number,
  workspaceId: string | null
): void {
  try {
    if (typeof localStorage === "undefined") return;
    const key = headerReserveStorageKey(slot);
    if (slot !== FIRST_SLOT || !workspaceId) {
      localStorage.removeItem(key);
      return;
    }
    const all = readAllEntries(slot);
    const wsKey = workspaceId.toLowerCase();
    if (!(wsKey in all)) return;
    delete all[wsKey];
    if (Object.keys(all).length > 0) {
      localStorage.setItem(key, JSON.stringify(all));
    } else {
      localStorage.removeItem(key);
    }
  } catch {
    // 못 읽는 저장소는 비울 대상을 특정할 수 없다.
  }
}
