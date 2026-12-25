import {useSyncExternalStore} from 'react';

import {NON_SECRET_KEYS, nonSecretStore, type NonSecretKey} from '../../storage/kv';

// =============================================================================
// 폰 온보딩의 기기 표지 (ADR-0193 증보 2026-12-10 D27, #6785). 이 폰에만 산다(MMKV).
//
//   phoneFinishSeen          P3 「준비됐어요」를 이미 본 계정(멤버 id). 「이미 본 계정에는 서지 않는다」.
//   phoneMacAgentCardClosed  P4 「에이전트 연결은 맥 앱에서」 카드를 닫은 자리(워크스페이스:멤버). 「닫으면 다시 서지 않는다」.
//   appRunsTold              홈의 「앱이 꺼진 횟수를 보내요」에 답한 계정(멤버 id, #8174). 답하기 전에는 보내지 않는다.
//
// 모두 **동기로** 읽는다: P3을 세울지, 기기 키 시트를 기다리게 할지를 첫 렌더에서 정해야 한다(비동기면 한 렌더 동안
// 틀린 화면이 선다). 저장소를 못 써도 이 실행 안에서는 메모리 값이 지킨다(다음 실행은 한 번 더 볼 수 있다 — 조용히
// 틀리는 것보다 낫다, `releaseNotes/seenStore.ts`와 같은 규칙).
//
// 서버 계약이 없다. 값은 id 뿐이고 글 · 토큰이 없다.
// =============================================================================

/** 목록 하나의 정원. 이 폰에 들어온 계정 수가 이보다 많아지면 오래된 것부터 잊는다(다시 한 번 볼 뿐이다). */
const CAP = 32;

const memory = new Map<NonSecretKey, string[]>();
const listeners = new Set<() => void>();

function norm(value: string): string {
  return value.trim().toLowerCase();
}

function read(key: NonSecretKey): string[] {
  const cached = memory.get(key);
  if (cached) return cached;
  let parsed: string[] = [];
  try {
    const raw = nonSecretStore().getString(key);
    const value: unknown = raw ? JSON.parse(raw) : [];
    if (Array.isArray(value)) {
      parsed = value.filter((entry): entry is string => typeof entry === 'string');
    }
  } catch {
    parsed = [];
  }
  memory.set(key, parsed);
  return parsed;
}

function add(key: NonSecretKey, entry: string): void {
  const list = read(key);
  if (list.includes(entry)) return;
  const next = [...list, entry].slice(-CAP);
  memory.set(key, next);
  try {
    nonSecretStore().set(key, JSON.stringify(next));
  } catch {
    // 메모리 값이 이번 실행을 지킨다(머리말).
  }
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// ---- P3 ------------------------------------------------------------------------

/** 이 계정이 이 폰에서 P3을 이미 봤는가. */
export function phoneFinishSeen(memberId: string): boolean {
  return read(NON_SECRET_KEYS.phoneFinishSeen).includes(norm(memberId));
}

/** P3을 봤다고 적는다(「oort 시작하기」를 눌렀을 때). */
export function markPhoneFinishSeen(memberId: string): void {
  add(NON_SECRET_KEYS.phoneFinishSeen, norm(memberId));
}

// ---- P4 카드 --------------------------------------------------------------------

function cardScope(workspaceId: string, memberId: string): string {
  return `${norm(workspaceId)}:${norm(memberId)}`;
}

export function macAgentCardClosed(workspaceId: string, memberId: string): boolean {
  return read(NON_SECRET_KEYS.phoneMacAgentCardClosed).includes(cardScope(workspaceId, memberId));
}

export function closeMacAgentCard(workspaceId: string, memberId: string): void {
  add(NON_SECRET_KEYS.phoneMacAgentCardClosed, cardScope(workspaceId, memberId));
}

/** 카드를 닫은 자리인가. 닫으면 그 렌더에 걷힌다. */
export function useMacAgentCardClosed(workspaceId: string, memberId: string): boolean {
  const snapshot = () => macAgentCardClosed(workspaceId, memberId);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

// ---- 앱이 꺼진 횟수 (#8174, ADR-0238 증보 1) ------------------------------------------

/** 이 사람이 「확인」이나 「끄기」를 눌렀는가. 화면에 떠 있던 것만으로는 답이 아니다. */
export function useAppRunsTold(memberId: string): boolean {
  const snapshot = () => read(NON_SECRET_KEYS.appRunsTold).includes(norm(memberId));
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export function markAppRunsTold(memberId: string): void {
  add(NON_SECRET_KEYS.appRunsTold, norm(memberId));
}

/** 시험 이음새: 메모리 값을 버려 다음 읽기가 저장소를 다시 본다. */
export function resetPhoneOnboardingMarksForTest(): void {
  memory.clear();
  listeners.clear();
}
