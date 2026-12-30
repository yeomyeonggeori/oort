import { useEffect, useSyncExternalStore } from "react";
import { useSession } from "@/app/session";
import { isMacDesktop } from "@/lib/tauri";
import type { AttachedList } from "@/lib/tauriRepoAttach";
import { isSignedIn, readAttached, type AttachPerson } from "./repoAttach";

// 이 맥에 붙은 것 (#8080). 화면을 열 때 셸에 한 번 읽고, 누른 뒤에는 그 답으로 바꾼다. 창 초점 · 다시 이어짐 · 시간은 셸을 부르지 않는다(D3-l).
// 폴더 이름은 이 맥의 화면에만 있다: 서버의 읽기를 담는 캐시에 넣지 않고, 보는 화면이 없어지면 잊는다.

interface Seen {
  who: string;
  list: AttachedList | null | undefined;
}
const NOTHING: Seen = { who: "", list: undefined };
let seen = NOTHING;
const watchers = new Set<() => void>();
const watch = (tell: () => void) => {
  watchers.add(tell);
  return () => {
    watchers.delete(tell);
    if (watchers.size === 0) seen = NOTHING;
  };
};
const nameOf = (me: AttachPerson) => `${me.workspaceId}:${me.memberId}`;

/** 방금 셸이 답한 것으로 바꾼다. 늦게 온 답은 버린다: 보는 화면이 없어졌거나 그 사이에 계정이 바뀌었다. */
export function showAttached(me: AttachPerson, list: AttachedList | null): void {
  if (watchers.size === 0 || !isSignedIn(me)) return;
  seen = { who: nameOf(me), list };
  for (const tell of watchers) tell();
}

export function useMe(): AttachPerson {
  const { workspaceId, session } = useSession();
  return { workspaceId, memberId: session.member.id };
}

/** `undefined`: 아직 안 읽었다(맥 앱이 아니면 계속). `null`: 셸이 답하지 않았다. */
export function useAttachedList({ workspaceId, memberId }: AttachPerson): AttachedList | null | undefined {
  const { who, list } = useSyncExternalStore(watch, () => seen);
  useEffect(() => {
    if (!isMacDesktop()) return;
    const me = { workspaceId, memberId };
    const before = seen;
    let isOn = true;
    // 읽는 사이에 누른 것의 답이 왔으면 그것이 더 새 것이다.
    void readAttached(me).then((read) => { if (isOn && seen === before) showAttached(me, read); });
    return () => { isOn = false; };
  }, [workspaceId, memberId]);
  return who === nameOf({ workspaceId, memberId }) ? list : undefined;
}
