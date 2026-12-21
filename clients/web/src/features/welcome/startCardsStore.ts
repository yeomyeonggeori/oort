import { FIRST_SLOT, slotScopedName } from "@momo/core/lib/accountSet";
import { getCurrentSlot, subscribeAccountSwitch } from "@/lib/session";

// =============================================================================
// 첫 대화의 「시작 카드」 상태 (#6840, ADR-0193 D26 · ADR-0185 2026-12-10 증보).
//
// 카드 묶음은 새로 들어온 사람의 첫 대화에만 선다. 그 「새로 들어왔다」는 표지가 이 문서다:
// 가입 · claim 이 빈 문서(`{}`)를 찍고(`markStartCardsPending`), 문서가 없는 사람(이미 쓰던 사람,
// 새 맥에서 로그인만 한 사람)에게는 초대 · AI 붙이기 · 내 컴퓨터의 에이전트 카드가 서지 않는다.
// 「폰에서도」 카드는 자기 저장소(`phoneLinkCardStore`)를 그대로 쓴다.
//
//   (값 없음)  카드가 선다.
//   done       끝냈다(초대 링크를 만들었다 · AI 화면을 열었다). 접힌 꼴로 선다.
//   dismissed  닫았다. 다시 서지 않는다.
//
// 이 기기 · 이 계정(칸) · 이 워크스페이스에만 남는다. 서버에 쓰지 않는다.
// =============================================================================

const PREFIX_BASE = "oort.startCards.v1";

export type StartCardSlot = "invite" | "ai" | "agent";
export type StartCardMark = "done" | "dismissed";
export type StartCardsDoc = Partial<Record<StartCardSlot, StartCardMark>>;

const SLOTS: readonly StartCardSlot[] = ["invite", "ai", "agent"];

const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

subscribeAccountSwitch(() => {
  emit();
});

function store(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function startCardsKey(workspaceId: string, slot: number = getCurrentSlot()): string {
  return `${slotScopedName(PREFIX_BASE, slot)}:${workspaceId.toLowerCase()}`;
}

function parse(raw: string | null): StartCardsDoc | null {
  if (raw === null) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
    const record = value as Record<string, unknown>;
    const doc: StartCardsDoc = {};
    for (const slot of SLOTS) {
      const mark = record[slot];
      if (mark === "done" || mark === "dismissed") doc[slot] = mark;
    }
    return doc;
  } catch {
    // 깨진 값도 「새로 들어온 사람」의 표지다. 카드를 지우지 않고 처음 꼴로 읽는다.
    return {};
  }
}

/** 이 워크스페이스의 카드 문서. 새로 들어온 사람이 아니면(표지 없음) null. */
export function readStartCards(
  workspaceId: string,
  slot: number = getCurrentSlot()
): StartCardsDoc | null {
  try {
    return parse(store()?.getItem(startCardsKey(workspaceId, slot)) ?? null);
  } catch {
    return null;
  }
}

/** `useSyncExternalStore` 용 한 줄 값(같은 문서면 같은 글자). */
export function readStartCardsSnapshot(workspaceId: string): string {
  const doc = readStartCards(workspaceId);
  return doc === null ? "" : JSON.stringify(doc);
}

function write(workspaceId: string, doc: StartCardsDoc, slot: number): void {
  try {
    store()?.setItem(startCardsKey(workspaceId, slot), JSON.stringify(doc));
  } catch {
    // 저장소를 거절하는 창(비공개 모드)에서는 카드가 이번 렌더에만 산다.
  }
  emit();
}

/**
 * 가입 · claim 이 찍는다. 이미 문서가 있으면(끝냄 · 닫음이 적혀 있으면) 되살리지 않는다.
 */
export function markStartCardsPending(
  workspaceId: string,
  slot: number = getCurrentSlot()
): void {
  if (readStartCards(workspaceId, slot) !== null) return;
  write(workspaceId, {}, slot);
}

/**
 * 카드 하나를 끝냄 · 닫음으로 적는다. 새로 들어온 사람이 아니면(문서 없음) 아무것도 쓰지 않는다:
 * 설정에서 초대 링크를 만든 기존 관리자에게 카드 문서가 새로 생기면 안 된다. 닫음은 끝냄보다 강하다.
 */
export function markStartCard(
  workspaceId: string,
  card: StartCardSlot,
  mark: StartCardMark,
  slot: number = getCurrentSlot()
): void {
  const doc = readStartCards(workspaceId, slot);
  if (doc === null) return;
  if (doc[card] === mark || doc[card] === "dismissed") return;
  write(workspaceId, { ...doc, [card]: mark }, slot);
}

export function forgetStartCards(slot: number, workspaceId: string | null): void {
  const storage = store();
  if (!storage) return;
  try {
    if (workspaceId) storage.removeItem(startCardsKey(workspaceId, slot));
    if (slot !== FIRST_SLOT) {
      const prefix = `${slotScopedName(PREFIX_BASE, slot)}:`;
      const keys: string[] = [];
      for (let i = 0; i < storage.length; i += 1) {
        const key = storage.key(i);
        if (key !== null && key.startsWith(prefix)) keys.push(key);
      }
      for (const key of keys) storage.removeItem(key);
    }
  } catch {
    // 저장소 거부
  }
  emit();
}

export function subscribeStartCards(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}
