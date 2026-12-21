// =============================================================================
// 온보딩 「연동과 권한」 장(O3, #7438) — 코딩 도구 연결 단일 표.
//
// - 도구 목록 · 순서는 `LOCAL_TOOL_IDS`(`claude`, `codex`, `grok`, `antigravity`), 이름은 `LOCAL_TOOL_NAME`을 정본으로 쓴다.
// - 표식은 지금의 글자 표식 사전 키(`AI_CONNECT_ROW_COPY` · `INSTALL_ONLY_TOOL_SPECS`)를 쓰고, 공식 설치 안내 주소는
//   `HARNESS_INSTALL_URL` · `INSTALL_ONLY_TOOL_GUIDE_URL` 한 곳에서 읽는다.
// - 도구별 연결 명령과 붙여 넣을 프롬프트는 이 표의 사전 키(`onboarding.access.command*`, `onboarding.access.prompt*`)
//   한 곳에서 읽고, 사이트의 코딩 도구 문서(`clients/site/docs/{ko,en}/coding-tools.md`)와 글자 단위로 같아야 한다.
// - 실제로 확인하지 못한 도구 · 방식(`grok`, `antigravity`)은 `null`로 두고 화면에서 「아직 안내하지 않아요」로 보인다.
//   그럴듯한 명령을 지어 보이지 않으며, 복사되는 글 어디에도 비밀 값이 들어가지 않는다.
// =============================================================================

import type { PlainMessageKey } from "../../i18n/keys";
import { INSTALL_ONLY_TOOL_GUIDE_URL, INSTALL_ONLY_TOOL_SPECS } from "../ai/localTools";
import { LOCAL_TOOL_IDS, type LocalToolId, type LocalToolProbe } from "../hostedAgents/detect";
import { AI_CONNECT_ROW_COPY, HARNESS_INSTALL_URL } from "./aiConnect";

/** 코딩 도구 연결 명령과 프롬프트가 참조하는 환경 변수 이름(실제 비밀 값은 넣지 않는다). */
export const CODING_TOOL_TOKEN_ENV_VAR = "OORT_TOKEN" as const;

/** 도구별 연결 명령과 붙여 넣을 프롬프트 사전 키(문서 정본과 1:1). 미확인 도구는 `null`. */
export interface CodingToolCopyKeys {
  readonly commandKey: PlainMessageKey;
  readonly promptKey: "onboarding.access.promptWithoutCli";
}

export interface OnboardingCodingToolSpec {
  readonly id: LocalToolId;
  readonly markKey: PlainMessageKey;
  readonly guideUrl: string;
  /** 지금 안내하는 도구면 명령 · 프롬프트 사전 키, 아직 안내하지 않으면 null. */
  readonly copy: CodingToolCopyKeys | null;
  /**
   * 복사 줄 바로 아래에 늘 보이는 경고 사전 키. 사이트 문서가 「설정 파일을 다시 써 무관한 줄이 지워진 일이
   * 관측됐으니 먼저 백업하라」고 적은 도구(Codex CLI)만 가지며, 문서와 같은 뜻인지 시험이 대조한다.
   */
  readonly warningKey: PlainMessageKey | null;
}

/** 도구 넷의 연결 안내 한 표. 순서는 `LOCAL_TOOL_IDS`와 같다. */
export const ONBOARDING_CODING_TOOLS: Readonly<Record<LocalToolId, OnboardingCodingToolSpec>> = {
  claude: {
    id: "claude",
    markKey: AI_CONNECT_ROW_COPY.claude.markKey,
    guideUrl: HARNESS_INSTALL_URL.claude,
    copy: {
      commandKey: "onboarding.access.commandClaude",
      promptKey: "onboarding.access.promptWithoutCli",
    },
    warningKey: null,
  },
  codex: {
    id: "codex",
    markKey: AI_CONNECT_ROW_COPY.codex.markKey,
    guideUrl: HARNESS_INSTALL_URL.codex,
    copy: {
      commandKey: "onboarding.access.commandCodex",
      promptKey: "onboarding.access.promptWithoutCli",
    },
    warningKey: "onboarding.access.codexBackupWarning",
  },
  grok: {
    id: "grok",
    markKey: INSTALL_ONLY_TOOL_SPECS.grok.markKey,
    guideUrl: INSTALL_ONLY_TOOL_GUIDE_URL.grok,
    copy: null,
    warningKey: null,
  },
  antigravity: {
    id: "antigravity",
    markKey: INSTALL_ONLY_TOOL_SPECS.antigravity.markKey,
    guideUrl: INSTALL_ONLY_TOOL_GUIDE_URL.antigravity,
    copy: null,
    warningKey: null,
  },
};

export const ONBOARDING_CODING_TOOL_LIST: readonly OnboardingCodingToolSpec[] = LOCAL_TOOL_IDS.map(
  (id) => ONBOARDING_CODING_TOOLS[id]
);

/** O3 「코딩 도구에 oort 연결」 카드의 상태. */
export type CodingToolsCardState = "browser" | "scanning" | "error" | "empty" | "ready";

export function codingToolsCardState(input: {
  desktop: boolean;
  scanning: boolean;
  failed: boolean;
  probes: readonly LocalToolProbe[] | null;
}): CodingToolsCardState {
  if (!input.desktop) return "browser";
  if (input.scanning) return "scanning";
  if (input.failed || input.probes === null) return "error";
  const anyInstalled = input.probes.some((probe) => probe.installed);
  return anyInstalled ? "ready" : "empty";
}
