import type { MessageRef, PlainMessageKey } from "../../i18n/keys";
import type { LocalHarnessId, LocalHarnessProbe } from "../hostedAgents/detect";
import type { HarnessPill } from "../onboarding/aiConnect";

// =============================================================================
// AI 허브 「내 도구」 하네스 카드 (ADR-0198 D3, #3568).
//
// 한 카드가 로그인 상태와 호스트 상태를 함께 말한다. 순수 함수만 있고 셸 호출·요청·
// 타이머는 웹이 한다. 규율:
//
// - 로그인 상태는 공식 CLI 상태 명령의 **종료 코드**만 본다(`detect_local_harnesses`가
//   이미 그렇게 돌린다). 만료와 미로그인은 구분하지 못하므로 둘 다 「다시 인증」이다.
// - 「연결 안 됨」은 **로그아웃 뒤 상태 명령이 로그인 아님을 알린 다음에만** 말한다
//   (`disconnectVerdict`). 로그아웃 CLI가 0으로 끝났다는 사실만으로는 말하지 않는다.
// - 호스트 상태는 서버 work host 읽기의 `online` 한 식을 그대로 읽는다. 서버는 구독
//   로그인 상태를 알지 못하고, 이 카드도 그것을 올리지 않는다.
// =============================================================================

// ---- 로그인 ---------------------------------------------------------------------

export type HarnessLoginView =
  | "connected"
  | "reauth"
  | "disconnected"
  | "logging-in"
  | "disconnecting"
  | "checking"
  | "unknown"
  | "not-installed";

/** 모달 컨트롤러가 알리는 로그인 진행. null이면 진행 중인 로그인이 없다. */
export type LoginProgress = "waiting" | "checking" | null;

/** 연결 끊기 진행. `idle`이면 시도한 적 없다. */
export type DisconnectProgress =
  | { phase: "idle" }
  | { phase: "signing-out" }
  | { phase: "verifying" }
  | { phase: "done" }
  | { phase: "failed"; reason: DisconnectFailure };

export type DisconnectFailure =
  | "logout-failed"
  | "still-logged-in"
  | "unknown"
  | "spawn"
  | "timeout";

export function harnessLoginView(input: {
  pill: HarnessPill;
  login: LoginProgress;
  disconnect: DisconnectProgress;
}): HarnessLoginView {
  const { pill, login, disconnect } = input;
  if (disconnect.phase === "signing-out" || disconnect.phase === "verifying") return "disconnecting";
  if (login !== null) return "logging-in";
  if (pill === "install") return "not-installed";
  if (pill === "ready") return "connected";
  if (pill === "checking") return "checking";
  if (pill === "recheck") return "unknown";
  // 로그인 아님. 끊기를 마치고 확인된 뒤에만 「연결 안 됨」이다.
  return disconnect.phase === "done" ? "disconnected" : "reauth";
}

export const HARNESS_LOGIN_VIEW_KEYS = {
  connected: "myTools.status.connected",
  reauth: "myTools.status.reauth",
  disconnected: "myTools.status.disconnected",
  "logging-in": "myTools.status.loggingIn",
  disconnecting: "myTools.status.disconnecting",
  checking: "myTools.status.checking",
  unknown: "myTools.status.needsCheck",
  "not-installed": "myTools.status.notInstalled",
} as const satisfies Record<HarnessLoginView, PlainMessageKey>;

/** 알약 색 갈래 (`AiPillTone`과 같은 낱말). */
export function harnessLoginTone(view: HarnessLoginView): "ok" | "warn" | "mute" | "run" {
  switch (view) {
    case "connected":
      return "ok";
    case "reauth":
      return "warn";
    case "logging-in":
    case "disconnecting":
    case "checking":
      return "run";
    default:
      return "mute";
  }
}

/**
 * 연결 끊기 판정. 로그아웃 CLI가 정상(0)으로 끝났고, **그 뒤에** 상태 명령이 로그인이
 * 아님을 알린 때만 `done`이다. 아직 로그인이면 `still-logged-in`, 상태 명령이 답하지
 * 않으면 `unknown`(끊겼다고 말하지 않는다).
 */
export function disconnectVerdict(
  harness: LocalHarnessId,
  exit: { code: number | null; signal: string | null } | null,
  probes: readonly LocalHarnessProbe[] | null
): DisconnectProgress {
  if (exit === null || exit.signal !== null || exit.code !== 0) {
    return { phase: "failed", reason: "logout-failed" };
  }
  const probe = probes?.find((row) => row.id === harness);
  if (!probe || !probe.installed || probe.auth === "unknown") {
    return { phase: "failed", reason: "unknown" };
  }
  return probe.auth === "logged_in"
    ? { phase: "failed", reason: "still-logged-in" }
    : { phase: "done" };
}

export const DISCONNECT_FAILED_KEYS = {
  "logout-failed": "myTools.disconnect.failedLogout",
  "still-logged-in": "myTools.disconnect.failedStillLoggedIn",
  unknown: "myTools.disconnect.failedUnknown",
  spawn: "myTools.disconnect.failedSpawn",
  timeout: "myTools.disconnect.failedTimeout",
} as const satisfies Record<DisconnectFailure, PlainMessageKey>;

// ---- 호스트 ---------------------------------------------------------------------

export type HostView = "on" | "off" | "unregistered" | "checking" | "unknown";

export const HOST_VIEW_KEYS = {
  on: "myTools.host.on",
  off: "myTools.host.off",
  unregistered: "myTools.host.unregistered",
  checking: "myTools.host.checking",
  unknown: "myTools.host.unknown",
} as const satisfies Record<HostView, PlainMessageKey>;

/** 호스트 상태 밑의 한 줄. 웹 탭은 그 맥 앞에 있지 않아서 「이 맥」이라 말하지 않는다. */
export function hostDetailKey(view: HostView, desktop: boolean): PlainMessageKey | null {
  switch (view) {
    case "on":
      return desktop ? "myTools.host.detailOnDesktop" : "myTools.host.detailOnWeb";
    case "off":
      return desktop ? "myTools.host.detailOffDesktop" : "myTools.host.detailOffWeb";
    case "unregistered":
      return desktop
        ? "myTools.host.detailUnregisteredDesktop"
        : "myTools.host.detailUnregisteredWeb";
    case "unknown":
      return "myTools.host.detailUnknown";
    case "checking":
      return null;
  }
}

export function hostTone(view: HostView): "ok" | "mute" | "run" {
  return view === "on" ? "ok" : view === "checking" ? "run" : "mute";
}

export interface HostRowLike {
  scope: string;
  ownerMemberId: string;
  revokedAtMs?: number;
  online: boolean;
}

/**
 * 내 호스트 상태. 내 것 = 범위가 member이고 소유자가 나이며 취소되지 않은 행.
 * 켜짐은 서버가 준 `online`(90초 heartbeat 창) 그대로다. 이 함수가 시간을 재지 않는다.
 */
export function myHostView(
  read: { state: "loading" } | { state: "error" } | { state: "ok"; hosts: readonly HostRowLike[] },
  memberId: string
): HostView {
  if (read.state === "loading") return "checking";
  if (read.state === "error") return "unknown";
  const mine = read.hosts.filter(
    (host) =>
      host.scope === "member" &&
      host.ownerMemberId.toLowerCase() === memberId.toLowerCase() &&
      !host.revokedAtMs
  );
  if (mine.length === 0) return "unregistered";
  return mine.some((host) => host.online) ? "on" : "off";
}

// ---- 개인 에이전트 (ADR-0198 증보 1 D7, P2 #3591) -----------------------------------

export type PersonalHarnessWire = "claude_code" | "codex";

export const PERSONAL_HARNESS_WIRE: Record<LocalHarnessId, PersonalHarnessWire> = {
  claude: "claude_code",
  codex: "codex",
};

export interface PersonalAgentSummary {
  id: string;
  handle: string;
  displayName: string;
  harness: PersonalHarnessWire;
  enabled: boolean;
  label: string;
}

/** 별칭은 멤버 핸들이다: 소문자 a-z 0-9 _ - 로 2~32자. 소문자로 접는다. */
export const PERSONAL_ALIAS_PATTERN = /^[a-z0-9_-]{2,32}$/;

export function normalizePersonalAlias(raw: string): string {
  return raw.trim().replace(/^@/, "").toLowerCase();
}

export function personalAliasValid(alias: string): boolean {
  return PERSONAL_ALIAS_PATTERN.test(alias);
}

export const PERSONAL_AGENT_KEYS = {
  toggleLabel: "myTools.personal.toggleLabel",
  toggleHint: "myTools.personal.toggleHint",
  aliasLabel: "myTools.personal.aliasLabel",
  aliasHint: "myTools.personal.aliasHint",
  aliasInvalid: "myTools.personal.aliasInvalid",
  enable: "myTools.personal.enable",
  disable: "myTools.personal.disable",
  cancel: "myTools.personal.cancel",
  badge: "myTools.personal.badge",
  badgeHint: "myTools.personal.badgeHint",
  offlineHint: "myTools.personal.offlineHint",
  off: "myTools.personal.off",
  // 「연결 끊기」는 이 맥의 CLI 로그인만 푼다(#4252). 멤버인 개인 에이전트는 스위치 하나로만 꺼지고, 꺼야 대화
  // 목록에서도 정리된다. 두 컨트롤이 한 카드에 있어서 「끊었는데 왜 남아 있나」가 되풀이됐다.
  //
  // 약속은 사이드바에서 사람이 보게 되는 결과와 같아야 한다(design-review #4252 M3): 끄면 서버 명부(활성만)에서 빠져 그 DM 이
  // 「나간 멤버」가 되고, 다 읽은 대화는 목록에서 정리된다(웹은 「⋯ › 숨긴 대화」로, #4228). 표면마다 정리되는 자리가 달라서
  // 낱말은 「정리돼요」 하나로 둔다. 두 문장은 한 번에 한 가지 일을 말한다(L5:
  // 길면 스위치에 포커스할 때마다 읽힌다). 컨트롤은 이름 그대로 부르고 「이 스위치」 같은 낱말을 새로 만들지 않는다.
  disconnectKeepsAgent: "myTools.personal.disconnectKeepsAgent",
  toolOffKeepsAgent: "myTools.personal.toolOffKeepsAgent",
  unavailable: "myTools.personal.unavailable",
  loadFailed: "myTools.personal.loadFailed",
  retry: "myTools.personal.retry",
} as const satisfies Record<string, PlainMessageKey>;

export function personalAgentEnabledHint(label: string): MessageRef<"myTools.personal.enabledHint"> {
  return { key: "myTools.personal.enabledHint", values: { label } };
}

export function personalAgentErrorKey(code: string | null): PlainMessageKey {
  switch (code) {
    case "personal_agent_alias_taken":
      return "myTools.personal.errAliasTaken";
    case "personal_agent_exists":
      return "myTools.personal.errExists";
    case "personal_agent_suspended":
      return "myTools.personal.errSuspended";
    case "personal_agent_not_found":
      return "myTools.personal.errNotFound";
    default:
      return "myTools.personal.errDefault";
  }
}

// ---- 카드 문장 --------------------------------------------------------------------

export const TOOLS_KEYS = {
  title: "myTools.header.title",
  cardMeaning: "myTools.header.cardMeaning",
  desktopSubtitle: "myTools.header.desktopSubtitle",
  webSubtitle: "myTools.header.webSubtitle",
  webLoginNote: "myTools.card.webLoginNote",
  webGetApp: "myTools.web.getApp",
  webOpenApp: "myTools.web.openApp",
  login: "myTools.card.login",
  open: "myTools.card.open",
  cancel: "myTools.card.cancel",
  loginChecking: "myTools.login.checking",
  disconnect: "myTools.card.disconnect",
  disconnectConfirm: "myTools.card.disconnectConfirm",
  disconnectKeep: "myTools.card.disconnectKeep",
  disconnectWarn: "myTools.card.disconnectWarn",
  disconnectSigningOut: "myTools.disconnect.signingOut",
  disconnectVerifying: "myTools.disconnect.verifying",
  retry: "myTools.card.retry",
  dismiss: "myTools.card.dismiss",
  registerHost: "myTools.card.registerHost",
  notInstalled: "myTools.card.notInstalled",
  checkFailed: "myTools.card.checkFailed",
  loginNotStored: "myTools.header.loginNotStored",
  hostRetry: "myTools.card.hostRetry",
  hostHead: "myTools.card.hostHead",
} as const satisfies Record<string, PlainMessageKey>;
