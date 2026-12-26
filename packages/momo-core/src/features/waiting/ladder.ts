import type { ComettoStep } from "../cometto/motion";
import { CONNECTION_KEYS, type ConnectionPlainKey } from "../connection/copyKeys";

// =============================================================================
// 기다림의 차례 (#8097, 확정 시안 logo-motion B 「굴러와요」). 켜기 · 대화 열기 · 데스크탑의 첫 로딩이 같은 표를 읽는다.
//
//   0.3초까지      아무것도 없다. 그 안에 끝나면 로더를 한 번도 보지 않는다
//   0.3초부터      별을 굴린다
//   3초부터        궁금 → 톡톡 두 번 → 굴리기 두 번을 되풀이한다(`WAIT_PLAY`)
//   6.5초부터      「연결이 느려요」
//   끊김           서서 멈춘다 + 「오프라인이에요」
//   다시 붙음      폴짝 한 번 + 「다시 연결됐어요」. 시계는 처음부터 다시 간다
//   준비됨         0.3초 안에 물러난다. **화면은 기다려 주지 않는다**: 준비된 것은 그 자리에서 바로 보이고, 로더는 그 위에서 비켜난다
//
// 여기는 시각만 안다. 언제 끊겼고 언제 준비됐는지는 화면이 알려 주고, 화면은 `next` 로 타이머 하나만 건다.
// 받아 둔 내용이 있는 화면은 이 표를 쓰지 않는다: 내용이 이미 보이고, 끊김은 지금 있는 띠와 카드가 제 말로 알린다.
// =============================================================================

/** 이 안에 끝나면 로더가 없다. */
export const WAIT_SHOW_MS = 300;
/** 로더가 나타나는 길이. */
export const WAIT_APPEAR_MS = 140;
/** 선 뒤 이만큼 지나면 논다. 굴리기 두 바퀴(3.04초)가 끝나는 자리에서 이어진다. */
export const WAIT_PLAY_MS = 3_000;
/** 「연결이 느려요」. */
export const WAIT_SLOW_MS = 6_500;
/** 물러나는 길이. */
export const WAIT_LEAVE_MS = 300;

/** 굴리기로 시작해서, 오래 기다리면 놀기를 되풀이한다. */
export const WAIT_ROLL: readonly ComettoStep[] = [{ move: "roll", laps: 1 }];
export const WAIT_PLAY: readonly ComettoStep[] = [
  { move: "curious", laps: 1 },
  { move: "tap", laps: 2 },
  { move: "roll", laps: 2 },
];

/** 한 번의 기다림. 시각은 모두 화면이 넘긴 `now`(밀리초)다. */
export interface Wait {
  /** 기다리기 시작한 때. 다시 붙으면 그때로 옮긴다. */
  readonly since: number;
  /** 로더가 서는 때. */
  readonly shows: number;
  readonly offline: boolean;
  /** 끊김을 보인 뒤 다시 붙었다. */
  readonly back: boolean;
  /** 준비된 때. */
  readonly done: number | null;
}

/**
 * 기다리기 시작한다. `carried` 는 이미 서 있던 그림을 이어받는 자리다(켜는 화면의 코메토). 그때는 0.3초를 비우지 않는다: 비우면 있던 그림이
 * 사라졌다 다시 선다.
 */
export function beginWait(now: number, { offline = false, carried = false } = {}): Wait {
  return { since: now, shows: carried ? now : now + WAIT_SHOW_MS, offline, back: false, done: null };
}

/** 소식이 바뀌었다. 바뀐 것이 없으면 같은 값을 돌려준다. */
export function turnWait(wait: Wait, now: number, { offline, ready }: { offline: boolean; ready: boolean }): Wait {
  if (wait.done !== null) return wait;
  if (ready) return { ...wait, done: now };
  if (offline === wait.offline) return wait;
  if (offline) return { ...wait, offline };
  // 끊김을 아직 보이지 않았으면 처음부터 붙어 있던 것과 같다: 「다시 연결됐어요」라고 말할 것이 없다.
  return now < wait.shows ? { ...wait, offline } : { ...wait, offline, back: true, since: now, shows: now };
}

export type WaitAct = "none" | "roll" | "play" | "off" | "leave";
export type WaitWord = "slow" | "offline" | "back";

export interface WaitView {
  readonly act: WaitAct;
  readonly word: WaitWord | null;
  /** 이만큼 뒤에 다시 물어본다. 없으면 소식이 올 때까지 이대로다. */
  readonly next: number | null;
}

export function waitView(wait: Wait, now: number): WaitView {
  if (wait.done !== null) {
    // 서기 전에 끝났으면 나타나지 않는다.
    const left = wait.done < wait.shows ? 0 : wait.done + WAIT_LEAVE_MS - now;
    return left > 0 ? { act: "leave", word: null, next: left } : { act: "none", word: null, next: null };
  }
  if (now < wait.shows) return { act: "none", word: null, next: wait.shows - now };
  if (wait.offline) return { act: "off", word: "offline", next: null };
  const plays = wait.shows + WAIT_PLAY_MS;
  const slows = wait.since + WAIT_SLOW_MS;
  const ahead = [plays, slows].filter((at) => at > now);
  return {
    act: now < plays ? "roll" : "play",
    word: now >= slows ? "slow" : wait.back ? "back" : null,
    next: ahead.length > 0 ? Math.min(...ahead) - now : null,
  };
}

/** 로더 아래의 말. 둘째 줄은 끊겼을 때만 있다. */
export const WAIT_WORDS: Readonly<Record<WaitWord, { readonly title: ConnectionPlainKey; readonly detail?: ConnectionPlainKey }>> = {
  slow: { title: CONNECTION_KEYS.waitSlow },
  offline: { title: CONNECTION_KEYS.offlineTitle, detail: CONNECTION_KEYS.waitOfflineDetail },
  back: { title: CONNECTION_KEYS.recovered },
};
