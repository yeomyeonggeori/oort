import type { CodexLoginAttempt } from "@momo/core/features/auth/callReadiness";
import { createContext, useContext } from "react";
import type { LocalHarnessId } from "@momo/core/features/hostedAgents/detect";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import type { PersonalAgentPort } from "@/features/aiHub/tools/personalAgentPort";

// =============================================================================
// 들어온 뒤 온보딩 틀과 장 사이의 자리 (#6816, ADR-0193 2026-12-10 증보 D21).
//
// 틀(`OnboardingFlow`)이 아래 이동 줄(「지금은 건너뛰기」 · 「이전」 · 「계속」)을 혼자 그린다.
// 자기 일이 있는 장(지금은 「내 컴퓨터의 에이전트」)은 자기 머리 줄 · 단추를 내려놓고, 틀의
// 「계속」 · 「지금은 건너뛰기」가 눌렸을 때 돌 자기 손을 이 자리에 맡긴다. 자리가 없으면(틀 밖 —
// 캡처 자세 · 다시 열기) 장은 예전처럼 자기 단추를 그린다.
// =============================================================================

export interface OnboardingStepActions {
  /** 틀의 「계속」. 장의 일을 마치고 틀의 다음 장으로 넘긴다. */
  primary: () => void;
  /** 틀의 「지금은 건너뛰기」. 장의 표지를 남기고 틀을 끝낸다(건너뜀). */
  skip: () => void;
  /** 틀의 「이전」. 장 안에서 한 걸음 물러났으면 true, 앞 장으로 가야 하면 false. */
  back?: () => boolean;
}

/** 장이 아래 이동 줄의 모습을 정하는 값(#8091). 장이 내려가면 기본으로 돌아간다. */
export interface OnboardingStepFrame {
  /** 지금은 「계속」할 수 없다(잇는 중 · 고른 것이 없음). 누름과 Enter가 함께 막힌다. */
  readonly primaryDisabled: boolean;
  /** 건너뛰기 단추의 글. 없으면 「지금은 건너뛰기」다. */
  readonly skipKey?: PlainMessageKey;
  /** 다 됐으면 건너뛸 것이 없다. 자리는 남겨 이동 줄이 움직이지 않는다. */
  readonly skipHidden?: boolean;
}

export interface OnboardingConnectedContext {
  readonly harness: LocalHarnessId;
  readonly isAdmin: boolean;
  readonly codexAttempt?: CodexLoginAttempt;
  readonly port?: PersonalAgentPort;
}

export interface OnboardingFlowSlot {
  /** 장이 자기 손을 맡긴다. 장이 내려가면 null을 맡긴다. */
  setStepActions: (actions: OnboardingStepActions | null) => void;
  /** 장 안에서 초점이 갈 곳을 잃었을 때 틀의 주 단추로 보낸다. */
  focusPrimary: () => void;
  /** 이 흐름에서 연결된(또는 이미 켜져 있던) 내 개인 에이전트의 이름. 준비가 풀리면 null로 내린다. */
  reportConnected: (handle: string | null, context?: OnboardingConnectedContext) => void;
  /** 장 안의 걸음 카드가 주 행동 단추를 들고 있는 동안 틀의 「계속」을 보조로 낮춰 주 단추를 1개로 유지한다. */
  setPrimaryDeemphasized?: (deemphasized: boolean) => void;
  /** 아래 이동 줄의 모습. null이면 기본. */
  setStepFrame?: (frame: OnboardingStepFrame | null) => void;
}

export const OnboardingFlowSlotContext = createContext<OnboardingFlowSlot | null>(null);

/** 틀의 오른쪽 자리(#8091). 장은 `OnboardingAside`로 칸을 세운다. */
export interface OnboardingAsideHost {
  readonly element: HTMLElement | null;
  readonly setOpen: (open: boolean) => void;
}

export const OnboardingAsideContext = createContext<OnboardingAsideHost | null>(null);

/** 틀 안에 선 장이면 자리, 틀 밖이면 null. */
export function useOnboardingFlowSlot(): OnboardingFlowSlot | null {
  return useContext(OnboardingFlowSlotContext);
}
