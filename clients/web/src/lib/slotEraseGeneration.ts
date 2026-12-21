/**
 * 계정 칸별 「지움 세대」 카운터 (ADR-0227 D5 · I-5, #6368 · #6422).
 *
 * 지우기 전에 시작한 비동기 작업이 지워진 뒤 늦게 돌아와 캐시·저장소를 다시 채우지 않도록,
 * 칸이 비워질 때마다 그 칸의 세대를 1 올려 시작 시점과 대조한다. 다른 칸의 세대는 건드리지 않는다.
 */
export interface SlotEraseGeneration {
  /** 이 칸의 현재 지움 세대. 지워진 적이 없으면 `0`. */
  current(slot: number): number;
  /** 이 칸이 지워졌음을 기록해 세대를 1 올린다. */
  bump(slot: number): number;
  /** 시작할 때 잡아 둔 세대(`started`)가 지금도 같은지 본다. 다르면 그사이 칸이 지워졌다. */
  isCurrent(slot: number, started: number): boolean;
  /** 시험 전용: 모든 칸의 세대를 초기화한다. */
  reset(): void;
}

export function createSlotEraseGeneration(): SlotEraseGeneration {
  const seqBySlot = new Map<number, number>();
  const current = (slot: number): number => seqBySlot.get(slot) ?? 0;
  return {
    current,
    bump(slot: number): number {
      const next = current(slot) + 1;
      seqBySlot.set(slot, next);
      return next;
    },
    isCurrent(slot: number, started: number): boolean {
      return current(slot) === started;
    },
    reset(): void {
      seqBySlot.clear();
    },
  };
}

/**
 * `currentAccountKey()` 형식(`"<slot>:<generation>"`)에서 칸 번호를 꺼낸다.
 * 형식이 맞지 않으면 첫 칸(`1`)으로 물러난다.
 */
export function slotOfAccountKey(accountKey: string): number {
  const colon = accountKey.indexOf(":");
  const parsed = Number(colon >= 0 ? accountKey.slice(0, colon) : accountKey);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : 1;
}
