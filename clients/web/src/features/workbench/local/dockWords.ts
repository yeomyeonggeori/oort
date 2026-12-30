import type { PlainMessageKey } from "@momo/core/i18n";
import { takesFinalForm } from "@momo/core/lib/koreanParticle";
import { TERMINAL_APP_BINDINGS } from "@momo/core/features/workbench/keymap";
import type { PaneMark, PaneSignal } from "@momo/core/features/workbench/paneStatus";
import type { useFormatMessage } from "@/i18n/useFormatMessage";
import type { LocalSessionView } from "./localSessions";
import { paneMarkOf } from "./paneAttention";

// 대화 옆 터미널이 세션을 부르는 말(#8091). 뜻은 코어의 상태 어휘(`PANE_MARK_LABEL` · `waitingLine` · `paneStatusSource`)와 같고, 여기서는
// 사전의 일곱 말로 읽는다.

type Format = ReturnType<typeof useFormatMessage>;

const STATE: Readonly<Record<PaneMark, PlainMessageKey>> = {
  waiting: "desktop.terminal.stateWaiting",
  running: "desktop.terminal.stateRunning",
  review: "desktop.terminal.stateReview",
  idle: "desktop.terminal.stateIdle",
  done: "desktop.terminal.stateDone",
  stopped: "desktop.terminal.stateStopped",
  failed: "desktop.terminal.stateFailed",
};

export function stateWord(format: Format, mark: PaneMark): string {
  return format(STATE[mark]);
}

/**
 * 탭 · 목록 · 알약, 「작업」 화면의 격자와 세션 목록이 그리는 상태. 신호가 없는 셸의 「실행 중」은 아는 것이 아니라 「쉬는지 도는지 모름」이다(`derivePaneStatus`). 프로그램이
 * 일한다고 알렸을 때만 「실행 중」이라 하고, 모르면 아무 말도 하지 않는다: 빈 셸 하나로 알약이 늘 켜져 있지 않는다.
 * 인박스 · 알림 · 끝낼 때 묻기의 판정은 그대로다(`paneStatusOf`).
 */
export function drawnMark(view: LocalSessionView | undefined): PaneMark | undefined {
  const mark = paneMarkOf(view);
  return mark === "running" && view?.signal !== "working" ? undefined : mark;
}

/** 새 셸의 키(앱이 가로채는 키 표의 것). 「+」와 ⌄ 목록이 함께 쓴다. */
export const NEW_SESSION_KEY = TERMINAL_APP_BINDINGS.find((binding) => binding.id === "new-session")?.keycaps[0];

/** 무엇을 기다리는가. */
export function waitWord(format: Format, signal: PaneSignal | null): string {
  if (signal === "waiting-permission") return format("desktop.terminal.waitsPermission");
  return format(signal === "waiting-input" ? "desktop.terminal.waitsAnswer" : "desktop.terminal.waitsInput");
}

/** 상태를 알린 프로그램. */
export function reportedWord(format: Format, name: string): string {
  return format("desktop.terminal.reported", { name, josa: takesFinalForm(name) ? "final" : "other" });
}
