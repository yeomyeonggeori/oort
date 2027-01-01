import type { NamedOne } from "@momo/core/features/dictation/names";
import type { RosterMember } from "@momo/core/lib/api";

// 말로 쓰기가 화면에 보이는 값 (#8098). 들은 글과 소리 크기는 1초에 열 번까지 바뀌므로 입력창의 상태에 싣지 않는다: 그것을 그리는 작은 부품만
// 이 저장소를 구독하고, 입력창은 단계가 바뀔 때만 다시 그린다.

export interface VoiceWords {
  /** 더 바뀌지 않는 글. */
  fixed: string;
  /** 아직 바뀔 수 있는 글. 흐리게 선다. */
  open: string;
  sec: number;
  /** 0(조용함)부터 9. */
  level: number;
  /** 받은 바이트와 받을 바이트. */
  got: number;
  total: number;
}

export const NO_WORDS: VoiceWords = { fixed: "", open: "", sec: 0, level: 0, got: 0, total: 0 };

export interface VoiceStore {
  get(): VoiceWords;
  set(next: Partial<VoiceWords>): void;
  subscribe(listener: () => void): () => void;
}

export function createVoiceStore(): VoiceStore {
  let words = NO_WORDS;
  const listeners = new Set<() => void>();
  return {
    get: () => words,
    set(next) {
      words = { ...words, ...next };
      listeners.forEach((listener) => listener());
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** 글 칸 위 한 줄이 말하는 것. */
export type VoiceNotice = "getting" | "halted" | "ready" | "denied" | "language" | "call" | "noMicrophone";

/** 이름을 권할 수 있는 사람 · 에이전트 · 채널. 얼굴은 멤버에게만 있다. */
export interface VoiceName extends NamedOne {
  member?: RosterMember;
}

// 마이크는 하나다: 대화와 스레드의 입력창이 함께 서 있어도 한쪽이 듣거나 받는 동안 다른 쪽의 마이크는 쉰다.
let holder: symbol | null = null;
const holders = new Set<() => void>();

export const voiceHolder = {
  get: () => holder,
  subscribe(listener: () => void) {
    holders.add(listener);
    return () => holders.delete(listener);
  },
  take(me: symbol): boolean {
    if (holder !== null && holder !== me) return false;
    holder = me;
    holders.forEach((listener) => listener());
    return true;
  },
  release(me: symbol) {
    if (holder !== me) return;
    holder = null;
    holders.forEach((listener) => listener());
  },
};
