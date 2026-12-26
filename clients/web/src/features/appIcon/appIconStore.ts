import { useEffect, useSyncExternalStore } from "react";
import { addAppIcon, listMadeAppIcons, readAppIcon, setAppIcon, undoAppIcon, type MadeAppIcon } from "@/lib/tauriAppIcon";

// =============================================================================
// 이 맥의 앱 아이콘 (#8158, ADR-0240 D5). 설정의 카드 · 만들기 창 · 대화의 카드가 **같은 것**을 본다: 한 곳에서 바꾸거나 되돌리면 나머지도
// 따라 바뀐다. 무엇을 입고 있는지는 맥 셸의 답이고, 웹에는 저장하지 않는다.
// =============================================================================

export interface AppIcons {
  /** 지금 입은 것: 앱에 든 것의 이름이거나 만든 것의 id다. `null`은 셸의 답이 아직 없다는 뜻이다. */
  readonly worn: string | null;
  /** 이 맥에서 만든 것, 오래된 차례. */
  readonly made: readonly MadeAppIcon[];
  /** 만든 것의 목록이 한 번이라도 왔나. 그 전의 `made`는 「없다」가 아니라 「모른다」다. */
  readonly listed: boolean;
}

const NOTHING: AppIcons = { worn: null, made: [], listed: false };
let now = NOTHING;
const listeners = new Set<() => void>();
function show(next: Partial<AppIcons>): void {
  now = { ...now, ...next };
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
/** 지금 아는 것. 그리는 화면은 `useAppIcons`로 읽는다. */
export const readAppIcons = (): AppIcons => now;

/** 바꾸기를 부른 차례와 목록을 읽은 차례. 늦게 온 답이 그새 새로 한 일을 덮지 않게 한다. */
let changes = 0;
let lists = 0;

async function readWorn(): Promise<void> {
  const mine = changes;
  const worn = await readAppIcon();
  if (mine === changes) show({ worn });
}

async function readMade(): Promise<void> {
  const mine = ++lists;
  const made = await listMadeAppIcons();
  if (mine === lists) show({ made, listed: true });
}

/** 이 맥의 아이콘을 읽어 온다. 보는 자리가 설 때마다 다시 읽는다. */
export function useAppIcons(): AppIcons {
  useEffect(() => {
    void readWorn();
    void readMade();
  }, []);
  return useSyncExternalStore(subscribe, readAppIcons, readAppIcons);
}

/** `refused`: 셸이 거절해서 입던 그대로다. `overtaken`: 그새 다른 것을 골라 그쪽이 화면을 맡는다. */
export type AppIconChange = "done" | "refused" | "overtaken";

async function change(ask: () => Promise<string | null>): Promise<AppIconChange> {
  const mine = ++changes;
  const worn = await ask();
  if (mine !== changes) return "overtaken";
  if (worn !== null) {
    show({ worn });
    return "done";
  }
  const still = await readAppIcon();
  if (mine !== changes) return "overtaken";
  show({ worn: still });
  return "refused";
}

/** 앱에 든 것이나 만든 것을 입는다. 누르는 순간 고른 것으로 보인다. */
export function wearAppIcon(icon: string): Promise<AppIconChange> {
  show({ worn: icon });
  return change(() => setAppIcon(icon));
}

export const undoAppIconChange = (): Promise<AppIconChange> => change(undoAppIcon);

/** 고른 그림으로 아이콘을 만들어 이 맥에 두고 입는다. `dataUrl`은 그 첨부의 PNG다. 둥근 네모와 여백은 셸이 맞춘다. */
export async function wearPictureAsAppIcon(attachmentId: string, dataUrl: string): Promise<AppIconChange> {
  const result = await change(() => addAppIcon(attachmentId, dataUrl.slice(dataUrl.indexOf(",") + 1)));
  await readMade();
  return result;
}

/** 시험 사이에 비운다. */
export function resetAppIconsForTest(): void {
  now = NOTHING;
  changes += 1;
  lists += 1;
}
