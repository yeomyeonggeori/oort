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
/** 쥔 입력창이 지금 마이크를 놓게 하는 법. */
let letGo: (() => void) | null = null;
const holders = new Set<() => void>();

export const voiceHolder = {
  get: () => holder,
  subscribe(listener: () => void) {
    holders.add(listener);
    return () => holders.delete(listener);
  },
  take(me: symbol, end: () => void): boolean {
    if (holder !== null && holder !== me) return false;
    holder = me;
    letGo = end;
    holders.forEach((listener) => listener());
    return true;
  },
  release(me: symbol) {
    if (holder !== me) return;
    holder = null;
    letGo = null;
    holders.forEach((listener) => listener());
  },
};

const closings = new Set<Promise<unknown>>();
/** 통화가 기다리는 끝. 앱이 답하지 않아도 통화를 붙잡지 않는다: 그 마이크는 앱의 60초 시계가 닫는다. */
const QUIET_MS = 5_000;

/** 앱이 마이크를 닫았다고 답할 때까지를 함께 본다. 다음 듣기와 통화는 그 뒤에 마이크를 연다. */
export const voiceMic = {
  closing(work: Promise<unknown>): void {
    const done = work.catch(() => undefined).finally(() => closings.delete(done));
    closings.add(done);
  },
  /** 닫히는 중인 것이 없으면 `null`. */
  closed(): Promise<void> | null {
    if (closings.size === 0) return null;
    return (async () => {
      while (closings.size > 0) await Promise.all(closings);
    })();
  },
  /** 말로 쓰는 중이면 끝맺고 마이크가 닫히기를 기다린다. 통화가 제 마이크를 켜기 전에 부른다. */
  quiet(): Promise<void> | null {
    letGo?.();
    const closed = voiceMic.closed();
    return closed && Promise.race([closed, new Promise<void>((resolve) => setTimeout(resolve, QUIET_MS))]);
  },
};

const ANSWER_MS = 3_000;
const TRIES = 3;

/** 앱이 그렇다고 답했는가. 거절했거나 답이 없으면 아니다. */
export function answered(ask: Promise<unknown>): Promise<boolean> {
  return new Promise((resolve) => {
    const late = setTimeout(() => resolve(false), ANSWER_MS);
    const say = (yes: boolean) => () => {
      clearTimeout(late);
      resolve(yes);
    };
    ask.then(say(true), say(false));
  });
}

/** 하던 말을 버리고 마이크를 닫는다. 앱이 닫았다고 답할 때까지 다시 청한다. */
export function closeTalk(): Promise<void> {
  const work = (async () => {
    const bridge = await import("@/lib/tauriDictation");
    for (let n = 0; n < TRIES; n += 1) {
      if (n > 0) await new Promise((resolve) => setTimeout(resolve, 300));
      if (await answered(bridge.dropDictation("talk"))) return;
    }
  })();
  voiceMic.closing(work);
  return work.catch(() => undefined);
}
