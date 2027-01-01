// =============================================================================
// 맥에서 말로 쓰기의 다리 (#8098, ADR-0232 증보 2). 짝은 `clients/desktop/src-tauri/src/dictation/`이고 계약은
// `clients/desktop/README.md`에 있다. `tauri.ts`와 따로 서는 까닭은 첫 묶음이다: 마이크를 누를 때 처음 받는다.
//
// 이 다리로 오는 것은 글 · 초 · 소리 크기(열 단계) · 받은 바이트 수뿐이다. 소리는 오지 않고, 이쪽에서 달라고 할 길도 없다.
// =============================================================================

import { invoke } from "./tauri";

/** 누른 결과. `listening`의 `id`는 끝낼 때 다시 쓴다. */
export type DictationStarted =
  | { kind: "listening"; id: number }
  | { kind: "getting"; total: number }
  | { kind: "noLanguage" }
  | { kind: "denied" }
  | { kind: "noMicrophone" }
  | { kind: "cancelled" };

export type DictationTold =
  | { kind: "getting"; got: number; total: number }
  | { kind: "got" }
  | { kind: "halted" }
  | { kind: "heard"; fixed: string; open: string; sec: number; level: number }
  | { kind: "ended"; why: "done" | "limit" | "away" | "device"; text: string };

/** `settings`: 허락이 여전히 없으면 맥의 마이크 설정을 연다. */
export async function startDictation(
  lang: string,
  settings: boolean,
  onTold: (told: DictationTold) => void
): Promise<DictationStarted> {
  const { Channel } = await import("@tauri-apps/api/core");
  const channel = new Channel<DictationTold>();
  channel.onmessage = onTold;
  return invoke("dictation_start", { lang, settings, onTold: channel });
}

/** 마이크는 이 답이 올 때 이미 꺼져 있다. 마지막 글은 `ended`로 온다. */
export function finishDictation(id: number): Promise<void> {
  return invoke("dictation_finish", { id });
}

/** 하던 말 · 받던 것 · 받아 둔 것 가운데 하나를 버린다. */
export function dropDictation(what: "talk" | "download" | "kept"): Promise<void> {
  return invoke("dictation_cancel", { what });
}

/** 받아 둔 것의 크기(바이트). */
export async function keptDictation(): Promise<number> {
  return (await invoke<{ kept: number }>("dictation_status")).kept;
}
