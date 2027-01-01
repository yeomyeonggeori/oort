import { useSyncExternalStore } from "react";
import { uuidEq, type Huddle } from "@momo/core/lib/api";
import type { HuddleLoadStatus } from "@momo/core/features/huddles/huddleModel";

// =============================================================================
// 지금 열려 있는 채널의 허들 투영을 채널 밖 표면에 건넨다 (#2766).
//
// 채널의 서 있는 허들은 채널 머리의 `useHuddle`이 REST로 읽고 실시간 신호로 고친다(한 채널에 투영은 하나). 그런데 그 사실을 알아야 하는 것이
// 머리 밖에도 있다: 타임라인 안 기록 글 카드(인원 · 참가 · 가득 참)와 셸의 단축키 · ⌘K 명령(「이 채널에서 시작 · 참가」). 같은 투영을 두 번
// 읽으면 두 곳이 서로 다른 때에 다른 말을 하므로(「세 장면이 같은 상태를 말한다」), 머리가 읽은 것을 **한 번 내놓고** 나머지가 구독한다.
//
// 내놓는 쪽은 `HuddleHeaderState` 하나이고(채널 화면마다 하나), 채널이 바뀌거나 화면이 내려가면 거둔다. 구독하는 쪽은 자기 채널 id를 넘겨 받는다:
// 다른 채널의 값은 받지 않는다(`null`). 아무도 내놓지 않는 자리(셸 없이 그린 시험 · 설정 화면)에서는 늘 `null`이다 — 그때 카드는 글의
// 값만으로 서고 참가 단추가 없다.
// =============================================================================

export interface HuddleChannelSnapshot {
  channelId: string;
  status: HuddleLoadStatus;
  /** 준비된 투영을 다시 읽는 중이다(#6468). `active === null`일 때 단축키 시작을 막는다. */
  refreshing?: boolean;
  active: Huddle | null;
  /** 이 채널의 허들에 소리가 붙어 있다. */
  joined: boolean;
  offline: boolean;
  /** 새 말을 할 수 없는 1:1이다(ADR-0241 D6): 시작도 참가도 하지 않는다. */
  locked?: boolean;
}

let snapshot: HuddleChannelSnapshot | null = null;
const listeners = new Set<() => void>();

function sameSnapshot(a: HuddleChannelSnapshot | null, b: HuddleChannelSnapshot | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.channelId === b.channelId &&
    a.status === b.status &&
    (a.refreshing ?? false) === (b.refreshing ?? false) &&
    a.active === b.active &&
    a.joined === b.joined &&
    a.offline === b.offline &&
    (a.locked ?? false) === (b.locked ?? false)
  );
}

function emit(): void {
  for (const listener of [...listeners]) listener();
}

/** 머리가 읽은 투영을 내놓는다. 같은 값이면 구독자를 깨우지 않는다(머리가 다시 그려질 때마다 부른다). */
export function publishHuddleChannel(next: HuddleChannelSnapshot): void {
  if (sameSnapshot(snapshot, next)) return;
  snapshot = next;
  emit();
}

/** 그 채널의 값을 거둔다. 이미 다른 채널이 내놓았으면(채널을 옮기는 사이의 겹침) 건드리지 않는다. */
export function clearHuddleChannel(channelId: string): void {
  if (snapshot === null || !uuidEq(snapshot.channelId, channelId)) return;
  snapshot = null;
  emit();
}

export function getHuddleChannelSnapshot(): HuddleChannelSnapshot | null {
  return snapshot;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 그 채널의 투영. 다른 채널의 것이거나 내놓은 곳이 없으면 `null`. */
export function useHuddleChannelSnapshot(channelId: string): HuddleChannelSnapshot | null {
  const current = useSyncExternalStore(subscribe, getHuddleChannelSnapshot, () => null);
  return current !== null && uuidEq(current.channelId, channelId) ? current : null;
}

/** 열려 있는 채널이 무엇이든 그 투영(셸의 단축키 · 명령용). */
export function useOpenHuddleChannel(): HuddleChannelSnapshot | null {
  return useSyncExternalStore(subscribe, getHuddleChannelSnapshot, () => null);
}

/** 시험이 장면을 바꾸고 되돌린다. */
export function resetHuddleChannelStoreForTest(): void {
  snapshot = null;
  listeners.clear();
}
