import { useEffect, useState, useSyncExternalStore } from "react";
import type { HarnessLoginPhase } from "@momo/core/features/onboarding/harnessLogin";
import type { PaneSignal } from "@momo/core/features/workbench/paneStatus";
import type { LoginController } from "./loginController";

/** 신호 없이 이만큼 지나면 오른쪽을 확인해 달라고만 한다(D25 3). 허락을 묻는다고 짐작하지 않는다. */
export const LOGIN_QUIET_MS = 60_000;

/** 칸을 봐 달라고 할 까닭. `look`은 신호가 아니라 지난 시간이다. */
export type LoginAsk = "permission" | "answer" | "look" | null;

export interface LoginWatch {
  readonly phase: HarnessLoginPhase["phase"] | null;
  readonly ask: LoginAsk;
}

const noop = () => () => undefined;

/** 로그인 칸의 상태와, 도구가 스스로 알린 닫힌 신호. 출력은 보지 않는다. */
export function useLoginWatch(controller: LoginController | null): LoginWatch {
  const readPhase = () => controller?.getState().status.phase ?? null;
  const readPane = () => controller?.getState().paneId ?? "";
  const phase = useSyncExternalStore(controller?.subscribe ?? noop, readPhase, readPhase);
  const paneId = useSyncExternalStore(controller?.subscribe ?? noop, readPane, readPane);
  const readSignal = () => controller?.sessions.getSnapshot().get(paneId)?.signal ?? null;
  const signal = useSyncExternalStore<PaneSignal | null>(controller?.sessions.subscribe ?? noop, readSignal, readSignal);
  const [quiet, setQuiet] = useState(false);
  useEffect(() => {
    setQuiet(false);
    if (phase !== "waiting") return;
    const timer = window.setTimeout(() => setQuiet(true), LOGIN_QUIET_MS);
    return () => window.clearTimeout(timer);
  }, [controller, paneId, phase, signal]);

  if (phase !== "waiting") return { phase, ask: null };
  if (signal === "waiting-permission") return { phase, ask: "permission" };
  if (signal === "waiting-input") return { phase, ask: "answer" };
  return { phase, ask: quiet ? "look" : null };
}
