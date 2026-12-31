import type { MessageRef, PlainMessageKey } from "../../i18n/keys";
import type { InstallOnlyToolView } from "../ai/localTools";
import type { CallReadinessStep, CallReadinessStepProgress } from "../auth/callReadiness";
import type { LocalHarnessId, LocalToolProbe } from "../hostedAgents/detect";
import type { HarnessPill } from "./aiConnect";

// =============================================================================
// 첫 실행 「내 컴퓨터의 에이전트」 순수 모델 (#6616, 시안 12 L1 · ADR-0228 로2).
//
// - 운영자와 초대받은 멤버 모두 팀 설정과 분리해 이 컴퓨터의 도구 넷(`claude` ·
//   `codex` · `grok` · `antigravity`)을 확인하고, 앞 둘은 로그인 뒤 별칭을 붙여 개인
//   에이전트로 연결한다. 뒤 둘은 설치 여부만 보며 로그인 검사 · 로그인 단추가 없다.
// - 네 상태(브라우저 · 막아 둔 서버 · 권한 부족 · 설치 0개)는 서로 겹치지 않는다.
// - 셸 호출 · 서버 요청 · 타이머는 웹이 한다. 이 파일은 순수 판정과 사전 키만 둔다.
// =============================================================================

export type LocalAgentStageView =
  | "browser"
  | "server-blocked"
  | "forbidden"
  | "empty"
  | "tools";

export interface LocalAgentStageViewInput {
  readonly isDesktop: boolean;
  /** 활성 정식 멤버(`owner` · `admin` · `member`)가 아니면 권한 부족. */
  readonly canConnectPersonal: boolean;
  /** `GET /personal-agents`가 403을 돌려주었는가. */
  readonly personalForbidden: boolean;
  /** 서버가 개인 연결을 막아 두었는가(`subscriptionAgentsEnabled === false` · 404/405 · 차단 거절). */
  readonly serverBlocked: boolean;
  /** 네 도구 감지 결과. 스캔 중이거나 null이면 설치 0개로 성급히 접지 않는다. */
  readonly probes: readonly LocalToolProbe[] | null;
  readonly scanning: boolean;
}

/**
 * 개인 에이전트를 연결할 수 있는 멤버인가(서버 `personal_agents.rs:require_owner`).
 * 활성 사람 `owner` · `admin` · `member`만 가능하고, 게스트 · 비활성 · 에이전트는 거절된다.
 * 명부가 아직 오기 전(`null`/`undefined`)에는 통과시키고 서버 403 또는 명부 도착으로 확정한다.
 */
export function memberCanConnectPersonalAgent(
  member: { kind: "human" | "agent"; role?: string; status?: string } | null | undefined
): boolean {
  if (!member) return true;
  if (member.kind !== "human") return false;
  if (member.status !== undefined && member.status !== "active") return false;
  if (member.role === undefined) return true;
  return member.role === "owner" || member.role === "admin" || member.role === "member";
}

/**
 * 네 경우(브라우저 · 막아 둔 서버 · 권한 부족 · 설치 0개)와 일반 도구 목록을 서로
 * 배타적으로 가른다.
 */
export function resolveLocalAgentStageView(
  input: LocalAgentStageViewInput
): LocalAgentStageView {
  if (!input.isDesktop) return "browser";
  if (input.serverBlocked) return "server-blocked";
  if (!input.canConnectPersonal || input.personalForbidden) return "forbidden";
  if (
    !input.scanning &&
    input.probes !== null &&
    input.probes.length > 0 &&
    input.probes.every((probe) => !probe.installed)
  ) {
    return "empty";
  }
  return "tools";
}

/**
 * 실측된 ACP 어댑터 설치 명령(ADR-0188 · #7463 MA5).
 * 온보딩은 명령 복사만 제공하고 대신 설치(실행)하지 않는다.
 */
export const ACP_ADAPTER_INSTALL_COMMAND: Readonly<Record<LocalHarnessId, string>> = {
  claude: "npm install -g @agentclientprotocol/claude-agent-acp",
  codex: "npm install -g @agentclientprotocol/codex-acp",
};

/**
 * 실행 자리 등록 직후 질문용 폴더 신호를 기다리는 시간 상수(ms, #7463 MA4).
 * 이 값 직전까지는 「준비 중」, 직후에는 「다시 확인」으로 구분한다.
 */
export const HOST_FOLDER_WAIT_MS = 15_000;

export type LocalAgentChipTone = "ok" | "warn" | "mute";

export type LocalAgentHarnessRowState =
  | "checking"
  | "not_found"
  | "needs_login"
  | "unknown"
  | "logged_in"
  | "installed"
  | "steps_remaining"
  | "connected";

export type LocalAgentHarnessAction =
  | "install"
  | "login"
  | "recheck"
  | "connect"
  | "resume"
  | null;

export type LocalAgentStatusMessage =
  | MessageRef<"onboarding.localAgent.statusConnected">
  | MessageRef<"onboarding.localAgent.statusStepsRemaining">
  | MessageRef<PlainMessageKey>;

export interface LocalAgentHarnessRowModel {
  readonly state: LocalAgentHarnessRowState;
  readonly tone: LocalAgentChipTone;
  readonly status: LocalAgentStatusMessage;
  readonly action: LocalAgentHarnessAction;
  readonly actionKey: PlainMessageKey | null;
}

/**
 * 앞 두 도구(`claude` · `codex`) 한 줄의 상태 칩과 끝 단추.
 * - 찾음 · 로그인 필요(챙길 것 색) → 「로그인」
 * - 찾음 · 로그인됨(좋음 색) → 「연결」
 * - 못 찾음(흐림 색) → 「설치 안내」
 * - 확인 필요(챙길 것 색) → 「다시 확인」
 * - 별칭 등록을 마쳐 켜진 상태(좋음 색) → 「연결됨 · @{handle}」
 */
export function localAgentHarnessRow(input: {
  readonly pill: HarnessPill;
  readonly connectedHandle: string | null;
  readonly readiness?: CallReadinessStepProgress | null;
  /**
   * True for tools whose runtime login is judged solely from the work host's
   * isolated report (e.g. Codex `CODEX_HOME`, ADR-0193 D24 8). Once an alias
   * exists and the CLI is installed, Mac's default login state must not hijack
   * the row away from `steps_remaining` / `resume` into default Mac login.
   */
  readonly hostReportedLogin?: boolean;
}): LocalAgentHarnessRowModel {
  const handle = input.connectedHandle?.trim() ?? "";
  const canShowConnectedAlias =
    handle !== "" &&
    (input.pill === "ready" ||
      (input.hostReportedLogin === true && input.pill !== "checking" && input.pill !== "install"));
  if (canShowConnectedAlias) {
    if (input.readiness != null && !input.readiness.ready) {
      return {
        state: "steps_remaining",
        tone: "warn",
        status: {
          key: "onboarding.localAgent.statusStepsRemaining",
          values: { handle, count: Math.max(1, input.readiness.remainingCount) },
        },
        action: "resume",
        actionKey: "onboarding.localAgent.actionResume",
      };
    }
    if (input.hostReportedLogin === true && input.readiness == null) {
      return {
        state: "steps_remaining",
        tone: "warn",
        status: {
          key: "onboarding.localAgent.statusStepsRemaining",
          values: { handle, count: 1 },
        },
        action: "resume",
        actionKey: "onboarding.localAgent.actionResume",
      };
    }
    return {
      state: "connected",
      tone: "ok",
      status: {
        key: "onboarding.localAgent.statusConnected",
        values: { handle },
      },
      action: null,
      actionKey: null,
    };
  }
  if (input.hostReportedLogin && input.pill !== "checking" && input.pill !== "install") {
    return {
      state: "installed",
      tone: "mute",
      status: { key: "myTools.status.installed" },
      action: "connect",
      actionKey: "onboarding.localAgent.actionConnect",
    };
  }
  switch (input.pill) {
    case "checking":
      return {
        state: "checking",
        tone: "mute",
        status: { key: "myTools.status.checking" },
        action: null,
        actionKey: null,
      };
    case "install":
      return {
        state: "not_found",
        tone: "mute",
        status: { key: "onboarding.localAgent.statusNotFound" },
        action: "install",
        actionKey: "onboarding.localAgent.actionInstallGuide",
      };
    case "login":
      return {
        state: "needs_login",
        tone: "warn",
        status: { key: "onboarding.localAgent.statusNeedsLogin" },
        action: "login",
        actionKey: "myTools.card.login",
      };
    case "recheck":
      return {
        state: "unknown",
        tone: "warn",
        status: { key: "myTools.status.needsCheck" },
        action: "recheck",
        actionKey: "onboarding.localAgent.actionRecheck",
      };
    case "ready":
      return {
        state: "logged_in",
        tone: "ok",
        status: { key: "onboarding.localAgent.statusLoggedIn" },
        action: "connect",
        actionKey: "onboarding.localAgent.actionConnect",
      };
  }
}

/** 뒤 두 도구(설치 여부만 보는 것)의 상태 칩 색. */
export function installOnlyChipTone(view: InstallOnlyToolView): LocalAgentChipTone {
  return view === "installed" ? "ok" : "mute";
}

/** 개인 에이전트 쓰기가 서버 정책 · 미지원으로 막혔는가. */
export function isPersonalAgentServerBlockedError(
  status: number,
  code: string | null
): boolean {
  if ((status === 404 || status === 405) && code === null) return true;
  return (
    code === "subscription_agents_disabled" ||
    code === "personal_agents_disabled"
  );
}

export function localAgentAliasDialogTitle(
  cli: string
): MessageRef<"onboarding.localAgent.aliasDialogTitle"> {
  return {
    key: "onboarding.localAgent.aliasDialogTitle",
    values: { cli },
  };
}

export function localAgentRowActionAria(
  tool: string,
  action: string
): MessageRef<"onboarding.localAgent.rowActionAria"> {
  return {
    key: "onboarding.localAgent.rowActionAria",
    values: { tool, action },
  };
}

export const LOCAL_AGENT_STAGE_KEYS = {
  eyebrow: "onboarding.localAgent.eyebrow",
  reentryEyebrow: "myTools.header.title",
  title: "onboarding.localAgent.title",
  heroTitle: "onboarding.localAgent.heroTitle",
  heroDetail: "onboarding.localAgent.heroDetail",
  toolsHeading: "onboarding.localAgent.toolsHeading",
  emptyHint: "onboarding.localAgent.emptyHint",
  privacyNote: "onboarding.localAgent.privacyNote",
  loginHelp: "onboarding.localAgent.loginHelp",
  skip: "onboarding.localAgent.skip",
  continue: "onboarding.localAgent.continue",
  back: "onboarding.localAgent.back",
  close: "onboarding.localAgent.close",
  browserTitle: "onboarding.localAgent.browserTitle",
  browserDetail: "onboarding.localAgent.browserDetail",
  serverBlockedTitle: "onboarding.localAgent.serverBlockedTitle",
  serverBlockedDetail: "onboarding.localAgent.serverBlockedDetail",
  forbiddenTitle: "onboarding.localAgent.forbiddenTitle",
  forbiddenDetail: "onboarding.localAgent.forbiddenDetail",
  offlineNote: "onboarding.localAgent.offlineNote",
  aliasDialogDetail: "onboarding.localAgent.aliasDialogDetail",
  aliasDialogLabel: "onboarding.localAgent.aliasDialogLabel",
  aliasDialogTaken: "onboarding.localAgent.aliasDialogTaken",
  aliasConfirm: "onboarding.localAgent.aliasConfirm",
  aliasConnecting: "onboarding.localAgent.aliasConnecting",
  commandStatus: "onboarding.localAgent.commandStatus",
  actionResume: "onboarding.localAgent.actionResume",
  serverNotAcceptingBanner: "onboarding.readiness.serverNotAcceptingBanner",
} as const satisfies Record<string, PlainMessageKey>;

/** 온보딩 걸음 카드(MA1~MA7 · MA9)의 단계별 짧은 이름 사전 키. */
export const ONBOARDING_READINESS_STEP_TITLE: Readonly<Record<CallReadinessStep, PlainMessageKey>> = {
  server_not_accepting: "onboarding.readiness.stepServerNotAccepting",
  not_desktop_app: "onboarding.readiness.stepNotDesktopApp",
  not_signing_device: "onboarding.readiness.stepSigningDevice",
  no_helper: "onboarding.readiness.stepAdapter",
  host_not_registered: "onboarding.readiness.stepWorkHost",
  registered_elsewhere: "onboarding.readiness.stepOtherAccount",
  tool_not_allowed: "onboarding.readiness.stepAllowlist",
  host_offline: "onboarding.readiness.stepHostOnline",
  no_question_folder: "onboarding.readiness.stepQuestionFolder",
  tool_profile_disabled: "onboarding.readiness.stepToolProfileDisabled",
  tool_login: "onboarding.readiness.stepToolLogin",
};

export const ONBOARDING_READINESS_KEYS = {
  later: "onboarding.readiness.later",
  doneHeading: "onboarding.readiness.doneHeading",
  doneListLabel: "onboarding.readiness.doneListLabel",
  upcomingListLabel: "onboarding.readiness.upcomingListLabel",
  signingDetail: "onboarding.readiness.signingDetail",
  signingDetailNoPassword: "onboarding.readiness.signingDetailNoPassword",
  signingPasswordLabel: "onboarding.readiness.signingPasswordLabel",
  signingAction: "onboarding.readiness.signingAction",
  signingRelinkAction: "onboarding.readiness.signingRelinkAction",
  signingBusy: "onboarding.readiness.signingBusy",
  hostNoticeRunHere: "onboarding.readiness.hostNoticeRunHere",
  hostNoticeWorkFolder: "onboarding.readiness.hostNoticeWorkFolder",
  hostNoticeAllDevices: "onboarding.readiness.hostNoticeAllDevices",
  hostRegisterAction: "onboarding.readiness.hostRegisterAction",
  hostRegistering: "onboarding.readiness.hostRegistering",
  hostNameConflictHint: "onboarding.readiness.hostNameConflictHint",
  hostNameLabel: "onboarding.readiness.hostNameLabel",
  folderWaiting: "onboarding.readiness.folderWaiting",
  folderTimedOut: "onboarding.readiness.folderTimedOut",
  recheckAction: "onboarding.readiness.recheckAction",
  hostStartAction: "onboarding.readiness.hostStartAction",
  adapterDetail: "onboarding.readiness.adapterDetail",
  copyCommand: "onboarding.readiness.copyCommand",
  copiedCommand: "onboarding.readiness.copiedCommand",
  allowlistDetail: "onboarding.readiness.allowlistDetail",
  otherAccountDetail: "onboarding.readiness.otherAccountDetail",
  ownershipUnknownDetail: "onboarding.readiness.ownershipUnknownDetail",
  serverNotAcceptingDetail: "onboarding.readiness.serverNotAcceptingDetail",
  toolProfileDisabledDetail: "onboarding.readiness.toolProfileDisabledDetail",
  toolProfileUnknownDetail: "onboarding.readiness.toolProfileUnknownDetail",
  toolProfileMemberLimitDetail: "onboarding.readiness.toolProfileMemberLimitDetail",
  toolLoginUnknown: "onboarding.readiness.toolLoginUnknown",
  toolLoginRequired: "onboarding.readiness.toolLoginRequired",
  localToolLoginRequired: "onboarding.readiness.localToolLoginRequired",
  openLoginAction: "onboarding.readiness.openLoginAction",
  stepUnknownDetail: "onboarding.readiness.stepUnknownDetail",
  wrongServerToken: "onboarding.readiness.wrongServerToken",
  sessionChanged: "onboarding.readiness.sessionChanged",
} as const satisfies Record<string, PlainMessageKey>;

/** 걸음 카드가 한 장면으로 설 때(온보딩 틀, #8091)의 제목 한 줄과 짧은 설명. */
export interface ReadinessSceneCopy {
  readonly title: PlainMessageKey;
  readonly detail: PlainMessageKey | null;
}

/**
 * 지금 걸음 하나만 쉬운 말로 말한다. 판정은 하지 않는다: 어느 걸음이 어떤 상태인지는
 * `callReadinessStepProgress`가 정하고, 읽지 못한 걸음은 끝났다고 하지 않는다(ADR-0193 D24).
 */
export function readinessSceneCopy(input: {
  step: CallReadinessStep | null;
  unknown: boolean;
  /** 기기 키는 있고 이 로그인에 다시 잇기만 하면 된다. */
  relink: boolean;
  needsPassword: boolean;
  hostStopped: boolean;
  timedOut: boolean;
  canCheckToolProfile: boolean;
}): ReadinessSceneCopy {
  const say = (title: PlainMessageKey, detail: PlainMessageKey | null = null): ReadinessSceneCopy => ({ title, detail });
  const { step } = input;
  if (step === null) return say("onboarding.readiness.sceneUnknown");
  if (input.unknown) {
    if (step === "registered_elsewhere") return say("onboarding.readiness.sceneOwnerUnknown");
    if (step === "tool_login") return say("onboarding.readiness.sceneLoginUnknown");
    if (step === "tool_profile_disabled" && !input.canCheckToolProfile) {
      return say("onboarding.readiness.sceneToolMember", "onboarding.readiness.sceneAskAdminOn");
    }
    return say("onboarding.readiness.sceneUnknown");
  }
  switch (step) {
    case "server_not_accepting":
      return say("onboarding.readiness.sceneServer", "onboarding.readiness.sceneAskOperator");
    case "not_desktop_app":
      return say("onboarding.readiness.stepNotDesktopApp");
    case "not_signing_device":
      return say(
        input.relink ? "onboarding.readiness.sceneRelink" : "onboarding.readiness.sceneSigning",
        input.needsPassword ? "onboarding.readiness.signingDetail" : "onboarding.readiness.signingDetailNoPassword"
      );
    case "no_helper":
      return say("onboarding.readiness.sceneAdapter", "onboarding.readiness.adapterDetail");
    case "host_not_registered":
      return say("onboarding.readiness.sceneHost");
    case "registered_elsewhere":
      return say("onboarding.readiness.otherAccountDetail");
    case "tool_not_allowed":
      return say("onboarding.readiness.sceneAllowlist", "onboarding.readiness.allowlistDetail");
    case "host_offline":
    case "no_question_folder":
      if (step === "host_offline" && input.hostStopped) return say("onboarding.readiness.sceneStopped");
      return say("onboarding.readiness.sceneWaiting", input.timedOut ? "onboarding.readiness.sceneWaitingLong" : null);
    case "tool_profile_disabled":
      return say("onboarding.readiness.sceneToolOff", "onboarding.readiness.sceneAskAdmin");
    case "tool_login":
      return say("onboarding.readiness.sceneLogin");
  }
}

/** 걸음 카드에 설 수 있는 등록 오류를 쉬운 말로. 이미 쉬운 말인 것은 그대로 둔다. */
const READINESS_PLAIN_ERROR: Partial<Record<PlainMessageKey, PlainMessageKey>> = {
  "auth.deviceKey.unsignedBuild": "onboarding.readiness.errApp",
  "auth.deviceKey.entitlementMissing": "onboarding.readiness.errApp",
  "auth.deviceKey.unsupported": "onboarding.readiness.errApp",
  "auth.deviceKey.changed": "onboarding.readiness.errChanged",
  "auth.deviceKey.notRootHere": "onboarding.readiness.errChanged",
  "auth.deviceKey.serverNotFound": "onboarding.readiness.errChanged",
  "auth.deviceKey.serverRebindRequired": "onboarding.readiness.errChanged",
  "auth.deviceKey.serverAlreadyRegistered": "onboarding.readiness.errAlready",
  "auth.deviceKey.hostPinnedOther": "onboarding.readiness.errPinned",
  "auth.deviceKey.pinRefused": "onboarding.readiness.errPinned",
  "auth.deviceKey.workHostNotRunning": "onboarding.readiness.errRegister",
  "auth.deviceKey.workHostOtherWorkspace": "onboarding.readiness.errPinned",
  "auth.deviceKey.workdRefused": "onboarding.readiness.errRegister",
  "auth.deviceKey.serverLinkedSession": "onboarding.readiness.errLinked",
  "settings.deviceKeys.registerFailed": "onboarding.readiness.errRegister",
  "settings.thisMac.errorNoAcpAdapter": "onboarding.readiness.errProgram",
  "settings.thisMac.errorAlreadyRegistered": "onboarding.readiness.errAlready",
  "settings.thisMac.errorServerUrlInvalid": "onboarding.readiness.errServer",
  "settings.thisMac.errorDisplayNameInvalid": "onboarding.readiness.errName",
  "settings.thisMac.errorSidecarMissing": "onboarding.readiness.errApp",
  "settings.thisMac.errorUnsupportedPlatform": "onboarding.readiness.errApp",
  "settings.thisMac.errorConfigUnreadable": "onboarding.readiness.errPinned",
  "settings.thisMac.errorNotRegistered": "onboarding.readiness.errChanged",
  "settings.thisMac.errorDefault": "onboarding.readiness.errRegister",
};

export const readinessErrorKey = (key: PlainMessageKey): PlainMessageKey => READINESS_PLAIN_ERROR[key] ?? key;
