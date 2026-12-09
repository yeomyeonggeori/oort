import { useSyncExternalStore } from "react";
import { slotScopedName } from "@momo/core/lib/accountSet";
import type { NotifyKind } from "@momo/core/features/notifications/model";
import { getCurrentSlot, subscribeAccountSwitch } from "@/lib/session";

/**
 * A4 kinds plus the reminder poll (A-41). Mentions/approvals/DMs ride
 * message.new; the two local-pane kinds come from `paneAttention` (#3339).
 *
 *   pane-waiting    — a local pane is waiting for input (응답 필요)
 *   work-mine-done  — a local pane finished (내 작업 끝남)
 *
 * 팀 작업 끝남 has no client-side signal yet (the server judges it, #3341), so
 * it has no switch here: a toggle that does nothing is worse than a row that
 * says 준비 중.
 */
export type DesktopNotifyKind =
  | NotifyKind
  | "reminder"
  | "pane-waiting"
  | "work-mine-done";

/**
 * Dock badge switches (#3339). The badge is the needs-me count (`useNeedsMeCount`, one source); these decide whether
 * it is drawn and whether unread DMs are added on top (core `dmUnreadForBadge`; like every share, muting and the pause do not
 * touch it, ADR-0124 D2·D4-A). The menu-bar
 * dot follows the same number (#5193).
 *
 * `dockDms` (#5660, owner 2026-11-11) replaces `dockDm` and is on by default. A stored `dockDm: false` cannot tell a deliberate
 * off from "another switch was saved" (every save writes the whole record), so owner 2026-11-12 (#5690): `dockDm` is never
 * read. A device without `dockDms` takes the new default (on); saving writes `dockDms` from then on and that value is kept.
 */
export type DockPrefKey = "dockBadge" | "dockDms";
export type DesktopPrefKey = DesktopNotifyKind | DockPrefKey;

// =============================================================================
// This-device desktop notification kinds (BF-A4 / #1887).
//
// Survey of the fire path (`notifiableKind` / `notifyDecision`):
//   mention      — server-recorded `props.mention_member_ids`
//   approval     — pending `approval_request`
//   thread-reply — a new reply from someone else in a thread the SERVER says this
//                  member follows (#4890; `threadFollowStore.ts`). On by default,
//                  and 「그만 따라가기」 is the per-thread off switch.
// Ordinary channel traffic, a DM without a mention, a thread reply in a thread
// this member does not follow, and an edit never become a banner. Reminder dues
// are a further kind and ride the 30s poll, not message.new.
//
// Workspace DND and the mention-exception live on the server (DND is read by
// `serverPause.ts` since #4197 and outranks the message and pane switches here;
// it does not reach `reminder`, see that file). These switches are
// localStorage, key shape `momo.web.*`, this origin only.
// =============================================================================

export const DESKTOP_NOTIFICATION_STORAGE_KEY = "momo.web.notifications.v1";

export type DesktopNotificationKinds = Record<DesktopPrefKey, boolean>;

export const DEFAULT_DESKTOP_NOTIFICATION_KINDS: DesktopNotificationKinds = {
  mention: true,
  approval: true,
  // 기본 켬(#4890, owner 10-31): 「참여한 스레드의 새 답글」. 따라가는 스레드만이라 그 자체가 선택이다.
  "thread-reply": true,
  reminder: true,
  // 기본 켬: 승인·응답 필요·멘션·내 작업 끝남. 기본 끔: 새 DM(owner 결정 2026-10-02).
  "pane-waiting": true,
  "work-mine-done": true,
  dm: false,
  dockBadge: true,
  // 기본 켬(#5660, owner 11-11): 안 읽은 DM은 메뉴 막대 점·독 배지도 켠다. 예전 키 `dockDm`은 읽지 않는다(owner 11-12, #5690): `dockDms`가 없으면 이 기본값을 쓴다.
  dockDms: true,
};

const PREFERENCE_KEYS = Object.keys(
  DEFAULT_DESKTOP_NOTIFICATION_KINDS
) as DesktopPrefKey[];

interface PreferenceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function browserStorage(): PreferenceStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function parseKinds(raw: string | null): DesktopNotificationKinds {
  if (raw === null || raw.trim() === "") {
    return { ...DEFAULT_DESKTOP_NOTIFICATION_KINDS };
  }
  try {
    const value: unknown = JSON.parse(raw);
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return { ...DEFAULT_DESKTOP_NOTIFICATION_KINDS };
    }
    const record = value as Record<string, unknown>;
    const next = { ...DEFAULT_DESKTOP_NOTIFICATION_KINDS };
    for (const key of PREFERENCE_KEYS) {
      if (typeof record[key] === "boolean") next[key] = record[key];
    }
    // 예전 키 `dockDm`(#3339)은 읽지 않는다(owner 11-12, #5690): 설정 저장이 기록 전체를 쓰므로 거기 적힌 「꺼짐」은 고른 것이 아니다.
    return next;
  } catch {
    return { ...DEFAULT_DESKTOP_NOTIFICATION_KINDS };
  }
}

export function desktopNotificationStorageKey(slot: number = getCurrentSlot()): string {
  return slotScopedName(DESKTOP_NOTIFICATION_STORAGE_KEY, slot);
}

function read(
  storage: PreferenceStorage | null = browserStorage(),
  slot: number = getCurrentSlot()
): DesktopNotificationKinds {
  try {
    return parseKinds(storage?.getItem(desktopNotificationStorageKey(slot)) ?? null);
  } catch {
    return { ...DEFAULT_DESKTOP_NOTIFICATION_KINDS };
  }
}

const kindsBySlot = new Map<number, DesktopNotificationKinds>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

subscribeAccountSwitch(() => {
  emit();
});

export function desktopNotificationKinds(slot: number = getCurrentSlot()): DesktopNotificationKinds {
  let current = kindsBySlot.get(slot);
  if (current === undefined) {
    current = read(browserStorage(), slot);
    kindsBySlot.set(slot, current);
  }
  return current;
}

export function subscribeDesktopNotificationKinds(
  listener: () => void
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function write(
  next: DesktopNotificationKinds,
  storage: PreferenceStorage | null,
  slot: number = getCurrentSlot()
): void {
  kindsBySlot.set(slot, next);
  try {
    storage?.setItem(
      desktopNotificationStorageKey(slot),
      JSON.stringify(next)
    );
  } catch {
    // Storage denial only narrows persistence to this tab.
  }
  emit();
}

export function setDesktopNotificationKind(
  kind: DesktopPrefKey,
  enabled: boolean,
  storage: PreferenceStorage | null = browserStorage(),
  slot: number = getCurrentSlot()
): void {
  const current = desktopNotificationKinds(slot);
  if (current[kind] === enabled) return;
  write({ ...current, [kind]: enabled }, storage, slot);
}

export function forgetDesktopNotificationKinds(slot: number): void {
  kindsBySlot.delete(slot);
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(desktopNotificationStorageKey(slot));
    }
  } catch {
    // Storage unavailable: nothing persisted to erase.
  }
  emit();
}

export function useDesktopNotificationKinds(): DesktopNotificationKinds {
  return useSyncExternalStore(
    subscribeDesktopNotificationKinds,
    () => desktopNotificationKinds(),
    () => desktopNotificationKinds()
  );
}

/** Test seam that models a reload from persistent storage. */
export function reloadDesktopNotificationKindsForTest(
  storage: PreferenceStorage | null,
  slot: number = getCurrentSlot()
): void {
  kindsBySlot.set(slot, read(storage, slot));
  emit();
}
