import { useSyncExternalStore } from "react";
import { uuidEq } from "@momo/core/lib/api";

// =============================================================================
// 지금 사이드바가 그리는 고정(별표) 목록을 대화 머리도 읽는다 (#8126 ④).
//
// 정본은 `useSidebarPrefs` 하나다: 서버가 준 목록 위에 아직 저장하지 않은 편집을 얹는다. 머리가 서버 값만 읽으면 별표를 붙이고 저장이 나갈 때까지
// 2초 동안 목록과 머리가 다른 말을 하고, 훅을 한 번 더 부르면 편집과 저장이 두 벌이 된다. 그래서 그 훅이 그리는 목록을 여기에 내놓기만 한다.
// =============================================================================

let starred: readonly string[] = [];
const listeners = new Set<() => void>();

/** `useSidebarPrefs`만 부른다. 목록을 아직 모르거나 사이드바가 내려가면 빈 목록이다. */
export function publishStarredChannels(next: readonly string[]): void {
  starred = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useChannelStarred(channelId: string): boolean {
  const read = () => starred.some((id) => uuidEq(id, channelId));
  return useSyncExternalStore(subscribe, read, read);
}
