// =============================================================================
// 「부를 준비」 — can the owner call their personal agent from here, and if not,
// which steps are left (#6739; ADR-0198 증보 1 D7 · ADR-0146 개정 D-11 ·
// ADR-0188 D2).
//
// Calling a personal agent needs several things to stand at once: the server
// takes signed calls, this client can sign (the Mac app, or an approved phone),
// this Mac is an instruction-signing device, one of my Macs is a registered work
// host with its helper, the host allows the tool, the host is online and it has
// told the server its question folder. Each surface used to read one of these on
// its own. This is the one judgment; the composer line, and later the
// onboarding step cards, read it.
//
// Four materials only, each of which may be unknown:
//   1. the server's signed-spawn flag (`signing-context`),
//   2. this device's signing key as the desktop shell says it,
//   3. this Mac's work host as the desktop shell says it,
//   4. the server's list of work hosts (online, question folder).
// Pure: no call, no timer, no storage. A material that could not be read makes
// its checks `unknown` — never `done`. The phone passes `none` for the two
// shell materials.
//
// The judgment is advisory. What is signed and where the call goes stay
// `callPersonalAgent` and the server's (the server is the gate).
// =============================================================================

import type { WorkHost } from "../../lib/api";
import type { PlainMessageKey } from "../../i18n/keys";
import type { DeviceKey } from "./deviceKeys";
import { toolKeyForHarness } from "./personalAgentCall";
import { INSTALL_ONLY_TOOL_IDS } from "../hostedAgents/detect";
import {
  thisMacState,
  type LocalWorkHostStatus,
  type WorkHostOwnership,
} from "../settings/thisMacHost";

/** The closed list of steps, in the order a person meets them. */
export const CALL_READINESS_STEPS = [
  /** The server does not take signed calls (its flag is off). Only an operator can change it. */
  "server_not_accepting",
  /** A browser tab: it holds no signing key. */
  "not_desktop_app",
  /** This Mac is not this workspace's instruction-signing device (or it must be reconnected, or this build cannot sign). */
  "not_signing_device",
  /** No work-host helper on this Mac: the build lacks it, or no ACP adapter was found. */
  "no_helper",
  /** None of my Macs is a registered work host. */
  "host_not_registered",
  /** This Mac is registered as another account's or another workspace's work host. */
  "registered_elsewhere",
  /** The host does not allow this tool (its allowlist was written without it). */
  "tool_not_allowed",
  /** The host is off or does not reach the server. */
  "host_offline",
  /** The host has not told the server its question folder yet. */
  "no_question_folder",
  /** D24 step 7: an administrator disabled this tool's workspace profile. */
  "tool_profile_disabled",
  /**
   * D24 step 8: the tool's login in the environment where the host runs it.
   * For host-isolated tools (Codex · Grok Build · Antigravity), judged solely
   * from the work host's report; for Claude Code (when `localToolLogin` is
   * provided), judged from this Mac's login status.
   */
  "tool_login",
] as const;

export type CallReadinessStep = (typeof CALL_READINESS_STEPS)[number];

/**
 * One check's state.
 *   done     the step stands;
 *   missing  the step is left to do;
 *   unknown  a material it needs could not be read — not done;
 *   waiting  it can be judged only after an earlier missing step is done
 *            (an unregistered Mac has no online state or folder to judge).
 */
export type CallReadinessStatus = "done" | "missing" | "unknown" | "waiting";

export interface CallReadinessCheck {
  step: CallReadinessStep;
  status: CallReadinessStatus;
}

export interface CallReadiness {
  /** Every step, in order, with its state. */
  checks: readonly CallReadinessCheck[];
  /** The missing steps, in order. */
  remaining: readonly CallReadinessStep[];
  /** The steps whose material could not be read. */
  unknown: readonly CallReadinessStep[];
  /** The steps that wait on an earlier missing one. */
  waiting: readonly CallReadinessStep[];
  /** The first missing step, or null. */
  first: CallReadinessStep | null;
  /** Nothing missing, unknown or waiting. */
  ready: boolean;
}

/** The desktop shell's `device_key_status`, as much as this judgment reads (structural). */
export interface SigningDeviceLocal {
  support: "ready" | "absent" | "unsupported" | "unsigned_build" | "entitlement_missing" | "error";
  publicKey: string | null;
  root: { keyId: string } | null;
}

/**
 * This Mac's instruction-signing state — the same words the settings card
 * 「지시 서명」 draws (`DeviceKeysBlock` reads its `bound` and `mute` from here).
 *   bound         this Mac's root row is live and bound: it signs;
 *   rebind        the row's sign-in ended (#3103): it signs nothing until moved;
 *   unregistered  no live root row for this Mac's key;
 *   unsupported   this build cannot sign;
 *   unknown       the server's key list was not read, and the shell holds a binding.
 * `keys` undefined = the list was not read.
 */
export type SigningDeviceState = "bound" | "rebind" | "unregistered" | "unsupported" | "unknown";

export function signingDeviceState(
  local: SigningDeviceLocal,
  keys: readonly DeviceKey[] | undefined
): SigningDeviceState {
  if (keys !== undefined) {
    const found = local.publicKey
      ? keys.find(
          (key) => key.platform === "macos" && key.publicKey === local.publicKey && key.state === "root"
        )
      : undefined;
    if (found !== undefined && !found.lineageLive) return "rebind";
    if (local.root !== null && found !== undefined && found.id === local.root.keyId) return "bound";
  }
  if (local.support !== "ready" && local.support !== "absent") return "unsupported";
  // No binding in the shell: not a signing device, whatever the list says.
  if (local.root === null) return "unregistered";
  return keys === undefined ? "unknown" : "unregistered";
}

/** A material from the desktop shell: its value, `none` (this surface has no such value — the phone, a browser) or `unknown`. */
export type ShellReading<T> = { kind: "value"; value: T } | { kind: "none" } | { kind: "unknown" };

export interface LocalHostReading {
  status: LocalWorkHostStatus;
  /** Whose registration this is, from the account on screen (`workHostOwnership`). */
  ownership: WorkHostOwnership;
  /**
   * The tools the registered host allows, when the shell says so. Absent or
   * null: not told — the allowlist check is `unknown` (the shell does not
   * report it yet; its `adapters` are what is on PATH now, not the allowlist).
   */
  allowedTools?: readonly string[] | null;
}

/** The login the work host reported for the place it runs a tool from (three words only). */
export type HostToolLogin = "logged_in" | "login_required" | "unknown";

/**
 * Tools whose step 8 login is judged solely from the work host's report (ADR-0193 D24 8 ·
 * ADR-0188 §8.14 X6, #7216 · #7463). Codex runs in the work host's own CODEX_HOME, so the
 * Mac shell's default `codex login status` is never used as evidence for step 8.
 */
const HOST_REPORTED_LOGIN_TOOLS: ReadonlySet<string> = new Set([
  ...INSTALL_ONLY_TOOL_IDS,
  "grok_build",
  "codex",
]);

export interface CallReadinessInput {
  /** The client calling: the Mac app, the phone, or a browser tab. */
  client: "desktop" | "phone" | "browser";
  /** Material 1: the server's signed-spawn flag. null = unknown. */
  signatureRequired: boolean | null;
  /** Material 2: this device's signing key and, when read, the server's key rows. */
  signingDevice: ShellReading<{ local: SigningDeviceLocal; keys: readonly DeviceKey[] | undefined }>;
  /** Material 3: this Mac's work host. */
  localHost: ShellReading<LocalHostReading>;
  /** Material 4: the server's work hosts. undefined = not read. */
  hosts: readonly WorkHost[] | undefined;
  selfId: string;
  workspaceId: string;
  /** The origin this client talks to (a registration on another server is elsewhere). */
  serverOrigin: string;
  /** The agent's harness (`claude_code`, `codex`) or tool key. */
  harness: string;
  /**
   * Step 8 for host-isolated tools (Codex · Grok Build · Antigravity): what the
   * work host reported, through the server. Absent or null = not reported:
   * `unknown`, never `done`. The desktop shell's install probe is never a
   * material for it.
   */
  hostToolLogin?: HostToolLogin | null;
  /** D24 8. After opening the dedicated login, wait for a newer heartbeat. */
  codexAttempt?: CodexLoginAttempt;
  /**
   * Step 8 for tools that use this Mac's own login (Claude Code, ADR-0193 D24 8).
   * Ignored for `HOST_REPORTED_LOGIN_TOOLS`. When provided (`!== undefined`),
   * `logged_in` -> `done`, `login_required` -> `missing`, `unknown`/null -> `unknown`.
   */
  localToolLogin?: HostToolLogin | null;
  /**
   * Step 7 (ADR-0193 D24 7): whether the workspace administrator allows this
   * tool's profile (`work_tool_profile.enabled`). `true` -> `done`, `false` ->
   * `missing`, `null` or omitted -> `unknown` (never `ready`).
   */
  toolProfileEnabled?: boolean | null;
  /**
   * When true (onboarding setup on this Mac, #7463 MA6), always verify this
   * Mac's own work-host ownership (`registered_elsewhere`) independently of
   * whether another Mac of mine appears in `hosts`.
   */
  verifyThisMacOwnership?: boolean;
}

function sameId(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export interface CodexLoginAttempt {
  hostId: string;
  after: number;
  /** A timeout leaves the recheck card up until the person asks again. */
  awaitingConfirmation: boolean;
}

/** D24 8. Even on a shared host, only the registered Mac's owner sees this bit. */
export function thisMacCodexHost(
  hosts: readonly WorkHost[] | undefined,
  registered: LocalWorkHostStatus["registered"],
  selfId: string,
  workspaceId: string
): WorkHost | null {
  if (!registered || !sameId(registered.ownerMemberId, selfId) ||
      !sameId(registered.workspaceId, workspaceId)) return null;
  return hosts?.find((host) =>
    sameId(host.id, registered.hostId) && sameId(host.workspaceId, workspaceId) &&
    sameId(host.ownerMemberId, selfId) && host.revokedAtMs === undefined
  ) ?? null;
}

export function codexHostLogin(host: WorkHost | null, attempt?: CodexLoginAttempt): HostToolLogin {
  if (host?.online !== true || host.revokedAtMs !== undefined) return "unknown";
  const value = host.capabilities?.codex_login;
  if (attempt && sameId(host.id, attempt.hostId)) {
    if (value === true && !(typeof host.lastSeenAtMs === "number" && host.lastSeenAtMs > attempt.after)) {
      return "unknown";
    }
    if (attempt.awaitingConfirmation) return "unknown";
  }
  return value === true ? "logged_in" : value === false ? "login_required" : "unknown";
}

/**
 * The host a call would go to — the same choice `pickCallHost` makes in the
 * web composer (mine, member scope, not revoked; online with a folder first,
 * then any with a folder), and when none has a folder, an online one, then any.
 */
function chosenHost(hosts: readonly WorkHost[], selfId: string): WorkHost | null {
  const mine = hosts.filter(
    (host) => host.scope === "member" && sameId(host.ownerMemberId, selfId) && host.revokedAtMs === undefined
  );
  const hasFolder = (host: WorkHost) => typeof host.defaultFolderId === "string" && host.defaultFolderId !== "";
  return (
    mine.find((host) => hasFolder(host) && host.online) ??
    mine.find(hasFolder) ??
    mine.find((host) => host.online) ??
    mine[0] ??
    null
  );
}

/** Is this Mac registered so that it cannot serve this account here (another account, another workspace or server)? */
function registeredElsewhere(input: CallReadinessInput, reading: LocalHostReading): boolean {
  const { ownership, status } = reading;
  if (ownership.kind === "other" || ownership.kind === "orphan") return true;
  if (status.registered === null) return false;
  return thisMacState(status, undefined, input.workspaceId, input.serverOrigin).kind === "elsewhere";
}

/** Does this Mac currently have the ACP adapter executable for `harness` on PATH? */
function adapterFoundForHarness(status: LocalWorkHostStatus, harness: string): boolean {
  const toolKey = toolKeyForHarness(harness);
  return status.adapters.some((a) => toolKeyForHarness(a.key) === toolKey && a.found);
}

/** Does this Mac lack the helper or ACP adapter it needs for `harness`? */
function helperMissing(status: LocalWorkHostStatus, harness: string): boolean {
  if (!status.sidecar) return true;
  return status.registered === null && !status.registrationUnreadable && !adapterFoundForHarness(status, harness);
}

/**
 * Evaluate this Mac's own work-host ownership status independently of the server host list.
 *   unknown  shell status/ownership could not be read or is corrupted;
 *   missing  registered to another account, orphan, or another workspace/server;
 *   done     unregistered or owned by this account on this workspace/server.
 */
function thisMacOwnershipStatus(
  input: CallReadinessInput,
  local: LocalHostReading | null
): CallReadinessStatus {
  if (
    local === null ||
    local.ownership.kind === "unreadable" ||
    local.status.registrationUnreadable === true ||
    local.status.registered?.ownerRecordUnreadable === true
  ) {
    return "unknown";
  }
  return registeredElsewhere(input, local) ? "missing" : "done";
}

export function callReadiness(input: CallReadinessInput): CallReadiness {
  const status = new Map<CallReadinessStep, CallReadinessStatus>();
  const set = (step: CallReadinessStep, value: CallReadinessStatus) => status.set(step, value);

  // 1. The server takes signed calls.
  set(
    "server_not_accepting",
    input.signatureRequired === null ? "unknown" : input.signatureRequired ? "done" : "missing"
  );

  // 2. A client that can sign.
  set("not_desktop_app", input.client === "browser" ? "missing" : "done");

  // 3. This Mac signs. A browser waits on step 2; the phone's own key is not a material here.
  if (input.client === "browser") set("not_signing_device", "waiting");
  else if (input.signingDevice.kind !== "value") set("not_signing_device", "unknown");
  else {
    const state = signingDeviceState(input.signingDevice.value.local, input.signingDevice.value.keys);
    set("not_signing_device", state === "bound" ? "done" : state === "unknown" ? "unknown" : "missing");
  }

  // 4–9. The host.
  const hostSteps: CallReadinessStep[] = [
    "no_helper",
    "host_not_registered",
    "registered_elsewhere",
    "tool_not_allowed",
    "host_offline",
    "no_question_folder",
  ];
  const local = input.localHost.kind === "value" ? input.localHost.value : null;
  const localOwnership = thisMacOwnershipStatus(input, local);
  // Onboarding prepares this particular Mac. A different Mac of mine may
  // be first in the composer's list, or already signed in.
  const localCodex = input.client === "desktop" && input.verifyThisMacOwnership &&
    toolKeyForHarness(input.harness) === "codex";
  const codexHost = localCodex
    ? thisMacCodexHost(input.hosts, local?.status.registered ?? null, input.selfId, input.workspaceId)
    : null;
  if (input.hosts === undefined) {
    for (const step of hostSteps) set(step, "unknown");
    if (input.verifyThisMacOwnership && input.client === "desktop") {
      set("registered_elsewhere", localOwnership);
    }
  } else {
    const host = localCodex ? codexHost : chosenHost(input.hosts, input.selfId);
    if (host === null) {
      // None of my Macs is a host: this Mac's own state says why.
      const noHelper = local === null ? "unknown" : helperMissing(local.status, input.harness) ? "missing" : "done";
      const elsewhere = localOwnership;
      const signingUnknownOnDesktop =
        input.verifyThisMacOwnership === true &&
        input.client === "desktop" &&
        status.get("not_signing_device") === "unknown";
      set("no_helper", noHelper);
      set(
        "host_not_registered",
        noHelper === "missing" || elsewhere === "missing" || signingUnknownOnDesktop ? "waiting" : "missing"
      );
      set("registered_elsewhere", elsewhere);
      set("tool_not_allowed", "waiting");
      set("host_offline", "waiting");
      set("no_question_folder", "waiting");
    } else {
      // One of my Macs is a host: verify this Mac still carries the helper & adapter when it is the chosen host.
      const isThisMac =
        local !== null && local.status.registered !== null && sameId(local.status.registered.hostId, host.id);
      set(
        "no_helper",
        isThisMac && (!local.status.sidecar || !adapterFoundForHarness(local.status, input.harness))
          ? "missing"
          : "done"
      );
      set("host_not_registered", "done");
      if (input.verifyThisMacOwnership && input.client === "desktop") {
        set("registered_elsewhere", localOwnership);
      } else if (isThisMac && localOwnership === "unknown") {
        set("registered_elsewhere", "unknown");
      } else {
        set("registered_elsewhere", "done");
      }
      const allowed = isThisMac ? local.allowedTools : undefined;
      set(
        "tool_not_allowed",
        allowed === undefined || allowed === null
          ? "unknown"
          : allowed.some((tool) => toolKeyForHarness(tool) === toolKeyForHarness(input.harness))
            ? "done"
            : "missing"
      );
      // Online: for this Mac, trust `thisMacState` directly so a locally stopped
      // workd (`running: false`) is immediately offline even while the server's
      // 90 s heartbeat window (`work_host_online.rs`) still reports online, while
      // a fresh registration reads online from its live heartbeat right away.
      const online = isThisMac
        ? thisMacState(local.status, input.hosts as WorkHost[], input.workspaceId, input.serverOrigin).kind ===
          "online"
        : host.online;
      set("host_offline", online ? "done" : "missing");
      set(
        "no_question_folder",
        typeof host.defaultFolderId === "string" && host.defaultFolderId !== "" ? "done" : "missing"
      );
    }
  }

  // 10. Step 7: administrator workspace tool profile allowance (ADR-0193 D24 7).
  set(
    "tool_profile_disabled",
    input.toolProfileEnabled === true
      ? "done"
      : input.toolProfileEnabled === false
        ? "missing"
        : "unknown"
  );

  // 11. Step 8: the tool's login.
  //     Host-isolated tools (Codex · Grok · Antigravity) use ONLY the work host's report.
  //     Other tools (Claude Code) use `localToolLogin` when provided by the caller.
  const hostReportsLogin = HOST_REPORTED_LOGIN_TOOLS.has(toolKeyForHarness(input.harness));
  const checkLocalLogin = !hostReportsLogin && input.localToolLogin !== undefined;
  const includeToolLogin = hostReportsLogin || checkLocalLogin;
  if (hostReportsLogin) {
    const login = localCodex
      ? localOwnership === "done" && local?.ownership.kind === "mine" && local.status.running
        ? codexHostLogin(codexHost, input.codexAttempt)
        : "unknown"
      : input.hostToolLogin;
    set(
      "tool_login",
      status.get("host_offline") === "waiting"
        ? "waiting"
        : login === "logged_in"
          ? "done"
          : login === "login_required"
            ? "missing"
            : "unknown"
    );
  } else if (checkLocalLogin) {
    const login = input.localToolLogin;
    set(
      "tool_login",
      login === "logged_in" ? "done" : login === "login_required" ? "missing" : "unknown"
    );
  }

  const steps = CALL_READINESS_STEPS.filter((step) => includeToolLogin || step !== "tool_login");
  const checks = steps.map((step) => ({ step, status: status.get(step) ?? "unknown" }));
  const of = (value: CallReadinessStatus) => checks.filter((check) => check.status === value).map((check) => check.step);
  const remaining = of("missing");
  const unknown = of("unknown");
  const waiting = of("waiting");
  return {
    checks,
    remaining,
    unknown,
    waiting,
    first: remaining[0] ?? null,
    ready: remaining.length === 0 && unknown.length === 0 && waiting.length === 0,
  };
}

/** The one sentence each step says (the composer line, and later the step cards). */
export const CALL_READINESS_MESSAGE = {
  server_not_accepting: "auth.personalCall.spawnDisabled",
  not_desktop_app: "auth.callReady.notDesktopApp",
  not_signing_device: "auth.callReady.notSigningDevice",
  no_helper: "auth.callReady.noHelper",
  host_not_registered: "auth.personalCall.hostNotFound",
  registered_elsewhere: "auth.callReady.registeredElsewhere",
  tool_not_allowed: "auth.callReady.toolNotAllowed",
  host_offline: "auth.callReady.hostOffline",
  no_question_folder: "auth.callReady.noQuestionFolder",
  tool_profile_disabled: "auth.callReady.toolProfileDisabled",
  tool_login: "auth.callReady.toolLogin",
} as const satisfies Record<CallReadinessStep, PlainMessageKey>;

/** Steps a person finishes in 설정 › 기기 (the settings cards there). */
export const CALL_READINESS_SETTINGS_STEPS: ReadonlySet<CallReadinessStep> = new Set<CallReadinessStep>([
  "not_signing_device",
  "no_helper",
  "host_not_registered",
  "registered_elsewhere",
  "tool_not_allowed",
]);

/**
 * Steps always shown in the onboarding step card (MA1~MA9) even once done, so
 * k / n advances smoothly as the user finishes each one. Precondition/blocker
 * steps (`server_not_accepting`, `not_desktop_app`, `registered_elsewhere`,
 * `no_helper`, `tool_not_allowed`) appear whenever they are not `done`.
 */
const ALWAYS_TRACKED_ONBOARDING_STEPS: ReadonlySet<CallReadinessStep> = new Set<CallReadinessStep>([
  "not_signing_device",
  "host_not_registered",
  "host_offline",
  "no_question_folder",
  "tool_login",
]);

export interface CallReadinessStepProgress {
  /** Ordered onboarding steps for this readiness snapshot. */
  readonly steps: readonly CallReadinessCheck[];
  /** Number of steps not yet `done` (`missing` + `unknown` + `waiting`). 0 iff `ready`. */
  readonly remainingCount: number;
  /** Total number of tracked steps (`n`). */
  readonly totalSteps: number;
  /** 1-based index of the current step (`k`), or `totalSteps` when all are done. */
  readonly currentIndex: number;
  /** Current step to highlight: first `missing`, else first `unknown`, else first `waiting`, else null. */
  readonly currentStep: CallReadinessStep | null;
  /** Steps already `done` (checked off). */
  readonly doneSteps: readonly CallReadinessStep[];
  /** Steps after `currentStep` that are not yet `done`. */
  readonly upcomingSteps: readonly CallReadinessStep[];
  /** True iff `readiness.ready` (nothing missing, unknown, or waiting). */
  readonly ready: boolean;
}

/**
 * Ownership and server preconditions that must be settled before offering any
 * registration action (signing device or work host) in the onboarding step card
 * (MA6, #7463).
 */
const ONBOARDING_PRECONDITION_STEPS: readonly CallReadinessStep[] = [
  "server_not_accepting",
  "not_desktop_app",
  "registered_elsewhere",
];

/**
 * Single source of truth for the onboarding step card (MA1, #7463): derives
 * remaining count, k / n, done checks, the one active step, and upcoming steps
 * directly from `callReadiness()`.
 */
export function callReadinessStepProgress(readiness: CallReadiness): CallReadinessStepProgress {
  const rawSteps = readiness.checks.filter(
    (check) =>
      ALWAYS_TRACKED_ONBOARDING_STEPS.has(check.step) ||
      check.status === "missing" ||
      check.status === "unknown"
  );
  // Place active precondition/ownership blockers ahead of registration steps so
  // MA6 (other account's Mac, unreadable/checking ownership, server not accepting)
  // always gates before MA2 signing-device or MA3 work-host registration.
  const preconditions: CallReadinessCheck[] = [];
  const rest: CallReadinessCheck[] = [];
  for (const check of rawSteps) {
    if (
      ONBOARDING_PRECONDITION_STEPS.includes(check.step) &&
      (check.status === "missing" || check.status === "unknown")
    ) {
      preconditions.push(check);
    } else {
      rest.push(check);
    }
  }
  const steps = [...preconditions, ...rest];
  const doneSteps = steps.filter((check) => check.status === "done").map((check) => check.step);
  // Pick the first precondition blocker, then the earliest missing OR unknown step
  // in dependency order so an unverified earlier step (e.g. MA2 signing device unknown)
  // never gets skipped to open a later registration step (e.g. MA3 work host).
  const current =
    preconditions[0] ??
    steps.find((check) => check.status === "missing" || check.status === "unknown") ??
    steps.find((check) => check.status === "waiting") ??
    null;
  const currentStep = current?.step ?? null;
  const currentPos = currentStep === null ? -1 : steps.findIndex((check) => check.step === currentStep);
  const upcomingSteps =
    currentPos < 0
      ? []
      : steps
          .slice(currentPos + 1)
          .filter((check) => check.status !== "done")
          .map((check) => check.step);
  const remainingCount = readiness.ready
    ? 0
    : steps.filter((check) => check.status !== "done").length;
  const totalSteps = steps.length;
  const currentIndex =
    totalSteps === 0 ? 0 : currentPos >= 0 ? currentPos + 1 : totalSteps;
  return {
    steps,
    remainingCount,
    totalSteps,
    currentIndex,
    currentStep,
    doneSteps,
    upcomingSteps,
    ready: readiness.ready,
  };
}
