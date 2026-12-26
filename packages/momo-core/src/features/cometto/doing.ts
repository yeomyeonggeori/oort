import type { AgentWorkingSignal } from "../agents/workingSignal";
import type { ComettoStep } from "./motion";

// =============================================================================
// 일하는 코메토가 무엇을 몇 번 하는가 (#8097, owner 2026-12-24 「A 톡톡과 C 굴리기를 함께, 유관한 상황에 유동적으로」).
//
// 폰 · 웹 · 데스크탑이 같은 규칙 하나를 읽는다. 화면은 지금 상태와 지난 시간만 넣고, 나온 대본을 재생기에 넘긴다.
//
//   말로 답하는 중, 20초까지        톡톡
//   20초를 넘긴 답 · 맡긴 일        굴리기. 네 바퀴에 한 번 톡톡이 섞인다
//   승인을 기다림                  궁금 한 번 → 쉬기
//   차례를 기다림 · 소식이 끊김      쉬기. 앞에 남은 일이 있으면 아직 일하는 것이 아니다
//   끝남                          신남 한 번 → 원래 얼굴
//   막힘 · 실패                    놀람 한 번 → 쉬기 → 원래 얼굴
//   처음 만남                      인사 한 번 → 원래 얼굴
//
// 쉬기에서 굴리기로 바로 넘어가면 자세가 튄다(윤곽 겹침 0.45). 그래서 긴 일의 대본은 톡톡으로 시작한다(0.84).
// **움직임은 「지금 하고 있다」는 주장이다.** 기다리는 쉬기는 30초쯤 숨 쉬다 멈춰 선다. 일하는 동안의 되풀이만 끝이 없다.
//
// 대본은 모두 상수다: 재생기는 같은 대본을 다시 받으면 하던 것을 잇는다.
// =============================================================================

export type ComettoDoing = "working" | "waiting" | "asking" | "done" | "failed" | "hello";

export interface ComettoPlan {
  readonly steps: readonly ComettoStep[];
  /** 마지막 줄 다음: 그 번호의 줄로 돌아간다 · 그 자리에 멈춰 선다 · 원래 얼굴로 돌아간다. */
  readonly then: number | "stay" | "face";
}

export interface ComettoFacts {
  readonly doing: ComettoDoing;
  /** 그 일을 시작한 지(ms). */
  readonly forMs: number;
  /** 맡긴 일인가. 아니면 말로 답하는 중이다. */
  readonly handed: boolean;
}

/** 답이 이보다 길어지면 긴 일이다. 「시키기」가 닫아도 된다고 말하는 때와 같다. */
export const COMETTO_LONG_AFTER_MS = 20_000;

const TALK: ComettoPlan = { steps: [{ move: "tap", laps: 1 }], then: 0 };
const LONG: ComettoPlan = { steps: [{ move: "tap", laps: 1 }, { move: "roll", laps: 4 }], then: 0 };
const REST: ComettoPlan = { steps: [{ move: "idle", laps: 22 }], then: "stay" };
const ASK: ComettoPlan = { steps: [{ move: "curious", laps: 1 }, { move: "idle", laps: 22 }], then: "stay" };
const GLAD: ComettoPlan = { steps: [{ move: "excited", laps: 1 }], then: "face" };
const OOPS: ComettoPlan = { steps: [{ move: "surprised", laps: 1 }, { move: "idle", laps: 3 }], then: "face" };
const HELLO: ComettoPlan = { steps: [{ move: "greeting", laps: 1 }], then: "face" };

export function comettoPlan({ doing, forMs, handed }: ComettoFacts): ComettoPlan {
  switch (doing) {
    case "working":
      return handed || forMs >= COMETTO_LONG_AFTER_MS ? LONG : TALK;
    case "waiting":
      return REST;
    case "asking":
      return ASK;
    case "done":
      return GLAD;
    case "failed":
      return OOPS;
    case "hello":
      return HELLO;
  }
}

/** 시간이 지나 대본이 바뀔 때까지(ms). 바뀔 일이 없으면 `null`. 화면은 이 때에 한 번만 다시 묻는다. */
export function comettoPlanTurnsIn({ doing, forMs, handed }: ComettoFacts): number | null {
  return doing === "working" && !handed && forMs < COMETTO_LONG_AFTER_MS ? COMETTO_LONG_AFTER_MS - forMs : null;
}

type Turn = Pick<AgentWorkingSignal, "state" | "server">;

/** 열린 턴이 말하는 것. 가져간 뒤 소식이 끊긴 일은 지금 하고 있다고 말하지 않는다. */
export function comettoDoingOf({ state, server }: Turn): ComettoDoing {
  if (state === "awaiting_approval") return server?.phase === "paused" ? "waiting" : "asking";
  return state === "working" && server?.leaseState !== "stale" ? "working" : "waiting";
}

/** 맡긴 일인가. 서버가 진행을 따로 적어 주는 턴이다(코메토에게는 작업으로 맡긴 일뿐이다). 말로 답하는 턴에는 그 기록이 없다. */
export const comettoHanded = ({ server }: Turn): boolean => server !== undefined;

/** 끝난 턴의 마지막 모습. 취소와 모르는 끝은 말하지 않는다: 원래 얼굴로 돌아간다. */
export function comettoEndOf(runStatus: string | undefined): "done" | "failed" | null {
  return runStatus === "succeeded" ? "done" : runStatus === "failed" || runStatus === "timed_out" ? "failed" : null;
}
