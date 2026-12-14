import type { PlainMessageKey } from "../../i18n/keys";
import type { InstallOnlyToolId, LocalToolProbe } from "../hostedAgents/detect";

// =============================================================================
// AI 허브 「내 도구」 4종 감지 모델 (#6494, ADR-0228 D1 · 상한 · 로1).
//
// - 앞 둘(`claude` · `codex`): 설치와 공식 로그인 상태(기존 `HarnessCard`).
// - 뒤 둘(`grok` · `antigravity`): 설치 여부만 확인하고 로그인 상태 명령은 0회.
//   도구마다 공식 안내로 가는 링크 하나를 둔다(ADR-0228 증보 2026-12-10 A1).
// - 셸은 도구 id · 설치 여부 · 세 값의 로그인 상태만 돌려준다(경로 · 버전 · 계정 ·
//   출력은 0글자). 알 수 없는 버전은 항상 빈 문자열(`""`)로 표현한다.
// - 새로 보이는 문구는 모두 7개 언어 사전 키(`myTools.*`)만 참조한다.
// =============================================================================

/**
 * 설치 여부만 확인하는 두 도구의 공식 안내 주소(https만, 셸 `open_external_url`).
 * 오프라인 환경에서 확인이 필요한 공식 경로는 여기 한 곳에 모아 둔다.
 */
export const INSTALL_ONLY_TOOL_GUIDE_URL: Readonly<Record<InstallOnlyToolId, string>> = {
  grok: "https://docs.x.ai/build/cli/headless-scripting",
  // 글자를 바꾸려면 ADR-0228 증보 2026-12-10 A1 「안내 주소」 줄을 먼저 고친다.
  antigravity: "https://antigravity.google/product/antigravity-cli",
};

export interface InstallOnlyToolSpec {
  readonly id: InstallOnlyToolId;
  readonly nameKey: PlainMessageKey;
  readonly markKey: PlainMessageKey;
  readonly detailKey: PlainMessageKey;
  readonly guideLabelKey: PlainMessageKey;
  readonly guideUrl: string;
}

export const INSTALL_ONLY_TOOL_SPECS: Readonly<Record<InstallOnlyToolId, InstallOnlyToolSpec>> = {
  grok: {
    id: "grok",
    nameKey: "myTools.tool.grokName",
    markKey: "myTools.tool.grokMark",
    detailKey: "myTools.installOnly.grokDetail",
    guideLabelKey: "myTools.installOnly.grokGuide",
    guideUrl: INSTALL_ONLY_TOOL_GUIDE_URL.grok,
  },
  antigravity: {
    id: "antigravity",
    nameKey: "myTools.tool.antigravityName",
    markKey: "myTools.tool.antigravityMark",
    detailKey: "myTools.installOnly.antigravityDetail",
    guideLabelKey: "myTools.installOnly.antigravityGuide",
    guideUrl: INSTALL_ONLY_TOOL_GUIDE_URL.antigravity,
  },
};

export type InstallOnlyToolView = "checking" | "installed" | "not-installed";

export function installOnlyToolView(
  probe: LocalToolProbe | null,
  scanning: boolean
): InstallOnlyToolView {
  if (scanning || probe === null) return "checking";
  return probe.installed ? "installed" : "not-installed";
}

export function installOnlyToolTone(view: InstallOnlyToolView): "ok" | "mute" | "run" {
  switch (view) {
    case "installed":
      return "ok";
    case "checking":
      return "run";
    case "not-installed":
      return "mute";
  }
}

export const INSTALL_ONLY_STATUS_KEYS: Readonly<Record<InstallOnlyToolView, PlainMessageKey>> = {
  checking: "myTools.status.checking",
  installed: "myTools.status.installed",
  "not-installed": "myTools.status.notInstalled",
};

/** 시간 초과 · 권한 부족 · 시작 실패(`unknown`)의 알약 문구(「확인 필요」). */
export const MY_TOOLS_UNKNOWN_STATUS_KEY: PlainMessageKey = "myTools.status.needsCheck";

export type MyToolsScanStatusKey =
  | "myTools.rescan.statusScanning"
  | "myTools.rescan.statusReady"
  | "myTools.rescan.statusDone";

export const MY_TOOLS_RESCAN_KEYS = {
  button: "myTools.rescan.button",
  scanning: "myTools.rescan.scanning",
  statusScanning: "myTools.rescan.statusScanning",
  statusReady: "myTools.rescan.statusReady",
  statusDone: "myTools.rescan.statusDone",
} as const satisfies {
  button: PlainMessageKey;
  scanning: PlainMessageKey;
  statusScanning: MyToolsScanStatusKey;
  statusReady: MyToolsScanStatusKey;
  statusDone: MyToolsScanStatusKey;
};

export const MY_TOOLS_INSTALL_ONLY_COMMON_KEYS = {
  webNote: "myTools.installOnly.webNote",
  openFailed: "myTools.installOnly.openFailed",
} as const satisfies Record<string, PlainMessageKey>;

export function myToolsScanStatusKey(input: {
  scanning: boolean;
  hasProbes: boolean;
  rescanned: boolean;
}): MyToolsScanStatusKey {
  if (input.scanning || !input.hasProbes) return MY_TOOLS_RESCAN_KEYS.statusScanning;
  return input.rescanned ? MY_TOOLS_RESCAN_KEYS.statusDone : MY_TOOLS_RESCAN_KEYS.statusReady;
}

/**
 * 알 수 없는 버전은 빈 값(`""`)으로 보인다(ADR-0228 로1).
 * 셸은 버전 문자열을 돌려주지 않으므로 이 함수는 늘 빈 값을 낸다.
 */
export function toolVersionDisplay(version: string | null | undefined): string {
  const trimmed = version?.trim() ?? "";
  return trimmed;
}
