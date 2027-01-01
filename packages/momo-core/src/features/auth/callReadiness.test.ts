import { describe, expect, it } from "vitest";
import type { WorkHost } from "../../lib/api";
import type { DeviceKey } from "./deviceKeys";
import {
  CALL_READINESS_MESSAGE,
  CALL_READINESS_STEPS,
  callReadiness,
  callReadinessStepProgress,
  codexHostLogin,
  signingDeviceState,
  type CallReadinessInput,
  type CallReadinessStep,
  type SigningDeviceLocal,
} from "./callReadiness";
import { thisMacState, type LocalWorkHostStatus } from "../settings/thisMacHost";

// 「부를 준비」 표본 표 (#6739). 모두 선 표본 하나와, 걸음마다 그 걸음 하나만 빠진 표본 하나씩.
// 판정의 줄 하나를 빼면 그 줄의 표본이 빨개진다.

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-00000000000a";
const OTHER = "00000000-0000-7000-8000-00000000000b";
const HOST = "00000000-0000-7000-8000-00000000f001";
const KEY = "00000000-0000-7000-8000-00000000d001";
const ORIGIN = "https://team.example.test";
const PUBLIC_KEY = "Al5MJdwsIiT7groXgUDS9kC6VMwSS1QutnuZEZlbxi5S";

function rootRow(over: Partial<DeviceKey> = {}): DeviceKey {
  return {
    id: KEY,
    workspaceId: WS,
    memberId: ME,
    alg: "p256",
    publicKey: PUBLIC_KEY,
    platform: "macos",
    label: "Mac",
    state: "root",
    canInstruct: true,
    current: true,
    lineageLive: true,
    createdAtMs: 0,
    ...over,
  };
}

function deviceLocal(over: Partial<SigningDeviceLocal> = {}): SigningDeviceLocal {
  return { support: "ready", publicKey: PUBLIC_KEY, root: { keyId: KEY }, ...over };
}

function macStatus(over: Partial<LocalWorkHostStatus> = {}): LocalWorkHostStatus {
  return {
    sidecar: true,
    registered: { hostId: HOST, workspaceId: WS, ownerMemberId: ME, serverUrl: ORIGIN },
    running: true,
    heartbeat: { lastOkAtMs: 1, failing: false },
    adapters: [{ key: "claude", executable: "claude-agent-acp", found: true }],
    workFolder: "/tmp/w",
    displayNameSuggestion: "Mac",
    ...over,
  };
}

function host(over: Partial<WorkHost> = {}): WorkHost {
  return {
    id: HOST,
    workspaceId: WS,
    scope: "member",
    ownerMemberId: ME,
    type: "app",
    displayName: "Mac",
    capabilities: {},
    createdAtMs: 0,
    online: true,
    defaultFolderId: "fld_0123456789abcdef0123",
    ...over,
  } as WorkHost;
}

/** 모두 선 맥 앱: 서버가 받고 · 이 맥이 서명 기기 · 이 맥이 등록된 실행 자리 · 도구 허용 · 온라인 · 폴더. */
function ready(over: Partial<CallReadinessInput> = {}): CallReadinessInput {
  return {
    client: "desktop",
    signatureRequired: true,
    signingDevice: { kind: "value", value: { local: deviceLocal(), keys: [rootRow()] } },
    localHost: {
      kind: "value",
      value: { status: macStatus(), ownership: { kind: "mine" }, allowedTools: ["claude"] },
    },
    hosts: [host()],
    selfId: ME,
    workspaceId: WS,
    serverOrigin: ORIGIN,
    harness: "claude_code",
    toolProfileEnabled: true,
    ...over,
  };
}

/** 등록 안 된 맥(내 실행 자리 0): 서버 목록은 비었고 이 맥은 어댑터를 찾은 상태. */
function unregisteredMac(status: Partial<LocalWorkHostStatus> = {}, ownership: { kind: "none" | "other" | "orphan"; slot?: number } = { kind: "none" }): Partial<CallReadinessInput> {
  return {
    hosts: [],
    localHost: {
      kind: "value",
      value: {
        status: macStatus({ registered: null, running: false, heartbeat: null, ...status }),
        ownership: ownership.kind === "other" ? { kind: "other", slot: ownership.slot ?? 2 } : { kind: ownership.kind },
      },
    },
  };
}

const ONE_MISSING: ReadonlyArray<[CallReadinessStep, Partial<CallReadinessInput>]> = [
  ["server_not_accepting", { signatureRequired: false }],
  ["not_desktop_app", { client: "browser", signingDevice: { kind: "none" } }],
  ["not_signing_device", { signingDevice: { kind: "value", value: { local: deviceLocal({ root: null }), keys: [] } } }],
  ["no_helper", unregisteredMac({ adapters: [{ key: "claude", executable: "claude-agent-acp", found: false }] })],
  ["host_not_registered", unregisteredMac()],
  [
    "registered_elsewhere",
    unregisteredMac({ registered: { hostId: HOST, workspaceId: WS, ownerMemberId: OTHER, serverUrl: ORIGIN } }, { kind: "other" }),
  ],
  [
    "tool_not_allowed",
    { localHost: { kind: "value", value: { status: macStatus(), ownership: { kind: "mine" }, allowedTools: ["codex"] } } },
  ],
  [
    "host_offline",
    {
      hosts: [host({ online: false })],
      localHost: {
        kind: "value",
        value: { status: macStatus({ running: false }), ownership: { kind: "mine" }, allowedTools: ["claude"] },
      },
    },
  ],
  ["no_question_folder", { hosts: [host({ defaultFolderId: undefined })] }],
  ["tool_profile_disabled", { toolProfileEnabled: false }],
  ["tool_login", { ...grokReady(), hostToolLogin: "login_required" }],
];

/** Grok Build on a host that allows it — everything stands but step 8, which only the host can tell. */
function grokReady(): Partial<CallReadinessInput> {
  return {
    harness: "grok",
    localHost: {
      kind: "value",
      value: {
        status: macStatus({ adapters: [{ key: "grok", executable: "grok", found: true }] }),
        ownership: { kind: "mine" },
        allowedTools: ["grok"],
      },
    },
  };
}

describe("callReadiness — the sample table", () => {
  it("the all-ready sample has no step left, nothing unknown, nothing waiting", () => {
    const result = callReadiness(ready());
    expect(result).toMatchObject({ remaining: [], unknown: [], waiting: [], first: null, ready: true });
    // Claude Code: step 8 is not judged here (the Mac shell's login check is its own card).
    expect(result.checks.map((check) => check.step)).toEqual(CALL_READINESS_STEPS.filter((step) => step !== "tool_login"));
    expect(result.checks.every((check) => check.status === "done")).toBe(true);
    const grok = callReadiness(ready({ ...grokReady(), hostToolLogin: "logged_in" }));
    expect(grok.checks.map((check) => check.step)).toEqual([...CALL_READINESS_STEPS]);
    expect(grok.ready).toBe(true);
  });

  it("covers every step of the closed list exactly once", () => {
    expect(ONE_MISSING.map(([step]) => step)).toEqual([...CALL_READINESS_STEPS]);
  });

  for (const [step, over] of ONE_MISSING) {
    it(`missing only 「${step}」 leaves exactly that step, and it is the first`, () => {
      const result = callReadiness(ready(over));
      expect(result.remaining).toEqual([step]);
      expect(result.first).toBe(step);
      expect(result.ready).toBe(false);
    });
  }

  it("a step that cannot be judged before an earlier one waits, it is not counted as done", () => {
    const noHelper = callReadiness(ready(ONE_MISSING[3]![1]));
    const status = (step: CallReadinessStep) => noHelper.checks.find((check) => check.step === step)?.status;
    expect(status("host_not_registered")).toBe("waiting");
    expect(status("host_offline")).toBe("waiting");
    expect(status("no_question_folder")).toBe("waiting");
    const elsewhere = callReadiness(ready(ONE_MISSING[5]![1]));
    expect(elsewhere.checks.find((check) => check.step === "host_not_registered")?.status).toBe("waiting");
  });

  it("the steps come in the order of the closed list", () => {
    const result = callReadiness(
      ready({
        signatureRequired: false,
        signingDevice: { kind: "value", value: { local: deviceLocal({ root: null }), keys: [] } },
        hosts: [host({ online: false, defaultFolderId: undefined })],
        localHost: { kind: "value", value: { status: macStatus({ running: false }), ownership: { kind: "mine" }, allowedTools: [] } },
      })
    );
    expect(result.remaining).toEqual([
      "server_not_accepting",
      "not_signing_device",
      "tool_not_allowed",
      "host_offline",
      "no_question_folder",
    ]);
  });
});

describe("callReadiness — a material that could not be read is unknown, never done", () => {
  it("the server's flag unknown", () => {
    const result = callReadiness(ready({ signatureRequired: null }));
    expect(result.unknown).toEqual(["server_not_accepting"]);
    expect(result.remaining).toEqual([]);
    expect(result.ready).toBe(false);
  });

  it("the shell's signing key unknown, and a binding the server's key list was not read for", () => {
    expect(callReadiness(ready({ signingDevice: { kind: "unknown" } })).unknown).toEqual(["not_signing_device"]);
    const notRead = callReadiness(ready({ signingDevice: { kind: "value", value: { local: deviceLocal(), keys: undefined } } }));
    expect(notRead.unknown).toEqual(["not_signing_device"]);
    expect(notRead.ready).toBe(false);
  });

  it("the server's host list unknown", () => {
    const result = callReadiness(ready({ hosts: undefined }));
    expect(result.unknown).toEqual([
      "no_helper",
      "host_not_registered",
      "registered_elsewhere",
      "tool_not_allowed",
      "host_offline",
      "no_question_folder",
    ]);
    expect(result.remaining).toEqual([]);
  });

  it("the host's allowlist not told (the shell does not report it yet)", () => {
    const result = callReadiness(
      ready({ localHost: { kind: "value", value: { status: macStatus(), ownership: { kind: "mine" } } } })
    );
    expect(result.unknown).toEqual(["tool_not_allowed"]);
    expect(result.remaining).toEqual([]);
  });

  it("this Mac's work host unknown while none of my Macs is a host", () => {
    const result = callReadiness(ready({ hosts: [], localHost: { kind: "unknown" } }));
    expect(result.remaining).toEqual(["host_not_registered"]);
    expect(result.unknown).toEqual(expect.arrayContaining(["no_helper", "registered_elsewhere"]));
  });

  it("administrator tool profile unknown (null or omitted) is unknown, never ready", () => {
    for (const toolProfileEnabled of [null, undefined] as const) {
      const result = callReadiness(ready({ toolProfileEnabled }));
      expect(result.unknown).toEqual(["tool_profile_disabled"]);
      expect(result.ready).toBe(false);
    }
  });
});

describe("callReadiness — other clients and other Macs", () => {
  it("the phone passes none for the shell materials and is not 「not the Mac app」", () => {
    const result = callReadiness(ready({ client: "phone", signingDevice: { kind: "none" }, localHost: { kind: "none" } }));
    expect(result.remaining).toEqual([]);
    expect(result.checks.find((check) => check.step === "not_desktop_app")?.status).toBe("done");
    expect(result.unknown).toEqual(["not_signing_device", "tool_not_allowed"]);
  });

  it("another of my Macs is the host: this Mac's own registration does not block", () => {
    const result = callReadiness(
      ready({
        hosts: [host({ id: "00000000-0000-7000-8000-00000000f0ff" })],
        localHost: { kind: "value", value: { status: macStatus({ registered: null }), ownership: { kind: "none" } } },
      })
    );
    expect(result.remaining).toEqual([]);
  });

  it("never counts a teammate's host, a workspace host or a revoked host as mine", () => {
    for (const other of [host({ ownerMemberId: OTHER }), host({ scope: "workspace" } as Partial<WorkHost>), host({ revokedAtMs: 5 })]) {
      expect(callReadiness(ready({ ...unregisteredMac(), hosts: [other] })).remaining).toEqual(["host_not_registered"]);
    }
  });

  it("a fresh registration reads online from the shell's heartbeat before the server's list says so", () => {
    const result = callReadiness(ready({ hosts: [host({ online: false })] }));
    expect(result.remaining).toEqual([]);
  });

  it("every step has its own sentence", () => {
    expect(Object.keys(CALL_READINESS_MESSAGE).sort()).toEqual([...CALL_READINESS_STEPS].sort());
  });
});

// D24 8번 걸음 (ADR-0188 §8.14 X6, #7216): Grok Build · Antigravity의 로그인은 실행 자리가 알린 값만 읽는다.
describe("callReadiness — step 8 reads the host's report only", () => {
  it("no report (absent, null, unknown) is 「확인하지 못했어요」, never ready — even with the tool installed on this Mac", () => {
    for (const hostToolLogin of [undefined, null, "unknown"] as const) {
      const result = callReadiness(ready({ ...grokReady(), hostToolLogin }));
      expect(result.unknown, String(hostToolLogin)).toEqual(["tool_login"]);
      expect(result.remaining).toEqual([]);
      expect(result.ready).toBe(false);
    }
  });

  it("Antigravity and the server's harness name for Grok Build take the same rule", () => {
    for (const harness of ["antigravity", "grok_build"]) {
      expect(callReadiness(ready({ ...grokReady(), harness })).unknown, harness).toContain("tool_login");
    }
  });

  it("waits while none of my Macs is a host", () => {
    const result = callReadiness(ready({ ...grokReady(), ...unregisteredMac(), hostToolLogin: "logged_in" }));
    expect(result.checks.find((check) => check.step === "tool_login")?.status).toBe("waiting");
  });

  it("Claude Code never gets step 8, while Codex uses the host report only (ADR-0193 D24 8, #7463)", () => {
    const claude = callReadiness(ready({ harness: "claude_code", hostToolLogin: "login_required" }));
    expect(claude.checks.some((check) => check.step === "tool_login")).toBe(false);

    // Codex runs in the work host's own CODEX_HOME: no report -> unknown (never ready),
    // login_required -> missing, logged_in -> done.
    const codexBase: Partial<CallReadinessInput> = {
      harness: "codex",
      localHost: {
        kind: "value",
        value: {
          status: macStatus({ adapters: [{ key: "codex", executable: "codex-acp", found: true }] }),
          ownership: { kind: "mine" },
          allowedTools: ["codex"],
        },
      },
    };
    for (const hostToolLogin of [undefined, null, "unknown"] as const) {
      const unknown = callReadiness(ready({ ...codexBase, hostToolLogin }));
      expect(unknown.unknown, `codex ${String(hostToolLogin)}`).toEqual(["tool_login"]);
      expect(unknown.ready, `codex ${String(hostToolLogin)}`).toBe(false);
    }
    const missing = callReadiness(ready({ ...codexBase, hostToolLogin: "login_required" }));
    expect(missing.remaining).toEqual(["tool_login"]);
    expect(missing.ready).toBe(false);
    const done = callReadiness(ready({ ...codexBase, hostToolLogin: "logged_in" }));
    expect(done.remaining).toEqual([]);
    expect(done.unknown).toEqual([]);
    expect(done.ready).toBe(true);
  });
});

describe("callReadinessStepProgress — single source for MA1 k / n and remaining count (#7463)", () => {
  it("reports remainingCount 0 and ready true only when every step is done", () => {
    const progress = callReadinessStepProgress(callReadiness(ready()));
    expect(progress.ready).toBe(true);
    expect(progress.remainingCount).toBe(0);
    expect(progress.currentStep).toBeNull();
    expect(progress.totalSteps).toBe(4);
    expect(progress.currentIndex).toBe(4);
    expect(progress.doneSteps).toEqual([
      "not_signing_device",
      "host_not_registered",
      "host_offline",
      "no_question_folder",
    ]);
    expect(progress.upcomingSteps).toEqual([]);
  });

  it("advances k / n as signing device, work host, and folder signal complete in order", () => {
    const step1 = callReadinessStepProgress(
      callReadiness(
        ready({
          signingDevice: { kind: "value", value: { local: deviceLocal({ root: null }), keys: [] } },
          ...unregisteredMac(),
        })
      )
    );
    expect(step1.ready).toBe(false);
    expect(step1.currentStep).toBe("not_signing_device");
    expect(step1.currentIndex).toBe(1);
    expect(step1.totalSteps).toBe(4);
    expect(step1.remainingCount).toBe(4);
    expect(step1.doneSteps).toEqual([]);
    expect(step1.upcomingSteps).toEqual(["host_not_registered", "host_offline", "no_question_folder"]);

    const step2 = callReadinessStepProgress(callReadiness(ready(unregisteredMac())));
    expect(step2.currentStep).toBe("host_not_registered");
    expect(step2.currentIndex).toBe(2);
    expect(step2.totalSteps).toBe(4);
    expect(step2.remainingCount).toBe(3);
    expect(step2.doneSteps).toEqual(["not_signing_device"]);
    expect(step2.upcomingSteps).toEqual(["host_offline", "no_question_folder"]);

    const step4 = callReadinessStepProgress(
      callReadiness(ready({ hosts: [host({ defaultFolderId: undefined })] }))
    );
    expect(step4.currentStep).toBe("no_question_folder");
    expect(step4.currentIndex).toBe(4);
    expect(step4.totalSteps).toBe(4);
    expect(step4.remainingCount).toBe(1);
    expect(step4.doneSteps).toEqual(["not_signing_device", "host_not_registered", "host_offline"]);
    expect(step4.upcomingSteps).toEqual([]);
  });

  it("never reports ready when an unknown step exists (e.g. Codex login not reported)", () => {
    const codexUnknown = callReadinessStepProgress(
      callReadiness(
        ready({
          harness: "codex",
          localHost: {
            kind: "value",
            value: {
              status: macStatus({ adapters: [{ key: "codex", executable: "codex-acp", found: true }] }),
              ownership: { kind: "mine" },
              allowedTools: ["codex"],
            },
          },
          hostToolLogin: null,
        })
      )
    );
    expect(codexUnknown.ready).toBe(false);
    expect(codexUnknown.remainingCount).toBe(1);
    expect(codexUnknown.currentStep).toBe("tool_login");
  });

  it("MA6 High 3: ownership check (other account or unknown/unreadable) blocks before signing-device and work-host registration", () => {
    const otherAccountAndUnsigned = callReadinessStepProgress(
      callReadiness(
        ready({
          signingDevice: { kind: "value", value: { local: deviceLocal({ root: null }), keys: [] } },
          hosts: [],
          localHost: {
            kind: "value",
            value: {
              status: macStatus({
                registered: { hostId: HOST, workspaceId: WS, ownerMemberId: OTHER, serverUrl: ORIGIN },
                running: false,
                heartbeat: null,
              }),
              ownership: { kind: "other", slot: 2 },
            },
          },
        })
      )
    );
    expect(otherAccountAndUnsigned.ready).toBe(false);
    expect(otherAccountAndUnsigned.currentStep).toBe("registered_elsewhere");
    expect(otherAccountAndUnsigned.currentIndex).toBe(1);

    const unreadableOwnership = callReadinessStepProgress(
      callReadiness(
        ready({
          signingDevice: { kind: "value", value: { local: deviceLocal({ root: null }), keys: [] } },
          hosts: [],
          localHost: { kind: "unknown" },
        })
      )
    );
    expect(unreadableOwnership.ready).toBe(false);
    expect(unreadableOwnership.currentStep).toBe("registered_elsewhere");
    expect(
      unreadableOwnership.steps.find((s) => s.step === "registered_elsewhere")?.status
    ).toBe("unknown");

    const ownerFileUnreadable = callReadinessStepProgress(
      callReadiness(
        ready({
          hosts: [],
          localHost: {
            kind: "value",
            value: {
              status: macStatus({ registered: null, registrationUnreadable: true, running: false, heartbeat: null }),
              ownership: { kind: "unreadable" },
            },
          },
        })
      )
    );
    expect(ownerFileUnreadable.ready).toBe(false);
    expect(ownerFileUnreadable.currentStep).toBe("registered_elsewhere");
    expect(
      ownerFileUnreadable.steps.find((s) => s.step === "registered_elsewhere")?.status
    ).toBe("unknown");
  });

  it("MA9 High 4: registered Mac missing current ACP adapter or Claude Code local login never reports ready", () => {
    const adapterRemoved = callReadiness(
      ready({
        localHost: {
          kind: "value",
          value: {
            status: macStatus({ adapters: [{ key: "claude", executable: "claude-agent-acp", found: false }] }),
            ownership: { kind: "mine" },
            allowedTools: ["claude"],
          },
        },
      })
    );
    expect(adapterRemoved.ready).toBe(false);
    expect(adapterRemoved.remaining).toContain("no_helper");

    const claudeOk = callReadiness(ready({ harness: "claude_code", localToolLogin: "logged_in" }));
    expect(claudeOk.ready).toBe(true);

    const claudeExpired = callReadiness(ready({ harness: "claude_code", localToolLogin: "login_required" }));
    expect(claudeExpired.ready).toBe(false);
    expect(claudeExpired.remaining).toEqual(["tool_login"]);

    const claudeUnknown = callReadiness(ready({ harness: "claude_code", localToolLogin: "unknown" }));
    expect(claudeUnknown.ready).toBe(false);
    expect(claudeUnknown.unknown).toEqual(["tool_login"]);

    // Codex still ignores localToolLogin and requires the work host's report.
    const codexStillUnknown = callReadiness(
      ready({
        harness: "codex",
        localHost: {
          kind: "value",
          value: {
            status: macStatus({ adapters: [{ key: "codex", executable: "codex-acp", found: true }] }),
            ownership: { kind: "mine" },
            allowedTools: ["codex"],
          },
        },
        localToolLogin: "logged_in",
        hostToolLogin: null,
      })
    );
    expect(codexStillUnknown.ready).toBe(false);
    expect(codexStillUnknown.unknown).toEqual(["tool_login"]);
  });

  it("MA6 High 3 (r2): onboarding verifies this Mac's ownership even when another of my Macs is in hosts", () => {
    const myOtherMac = host({ id: "00000000-0000-7000-8000-00000000f099" });

    // 1. Another account owns this Mac + another Mac of mine exists in server hosts -> blocked by MA6.
    const otherMacWithMyServerRow = callReadinessStepProgress(
      callReadiness(
        ready({
          verifyThisMacOwnership: true,
          signingDevice: { kind: "value", value: { local: deviceLocal({ root: null }), keys: [] } },
          hosts: [myOtherMac],
          localHost: {
            kind: "value",
            value: {
              status: macStatus({
                registered: { hostId: HOST, workspaceId: WS, ownerMemberId: OTHER, serverUrl: ORIGIN },
                running: false,
                heartbeat: null,
              }),
              ownership: { kind: "other", slot: 2 },
            },
          },
        })
      )
    );
    expect(otherMacWithMyServerRow.ready).toBe(false);
    expect(otherMacWithMyServerRow.currentStep).toBe("registered_elsewhere");
    expect(
      otherMacWithMyServerRow.steps.find((s) => s.step === "registered_elsewhere")?.status
    ).toBe("missing");

    // 2. This Mac could not be read + another Mac of mine exists -> unknown, never opens signing registration.
    const unreadableWithMyServerRow = callReadinessStepProgress(
      callReadiness(
        ready({
          verifyThisMacOwnership: true,
          signingDevice: { kind: "value", value: { local: deviceLocal({ root: null }), keys: [] } },
          hosts: [myOtherMac],
          localHost: { kind: "unknown" },
        })
      )
    );
    expect(unreadableWithMyServerRow.ready).toBe(false);
    expect(unreadableWithMyServerRow.currentStep).toBe("registered_elsewhere");
    expect(
      unreadableWithMyServerRow.steps.find((s) => s.step === "registered_elsewhere")?.status
    ).toBe("unknown");

    // 3. Same hostId on server and this Mac, but owner record is unreadable -> NEVER ready (even without onboarding flag).
    const sameHostUnreadableOwner = callReadiness(
      ready({
        hosts: [host()],
        localHost: {
          kind: "value",
          value: {
            status: macStatus({
              registered: {
                hostId: HOST,
                workspaceId: WS,
                ownerMemberId: ME,
                serverUrl: ORIGIN,
                ownerRecordUnreadable: true,
              },
            }),
            ownership: { kind: "unreadable" },
            allowedTools: ["claude"],
          },
        },
      })
    );
    expect(sameHostUnreadableOwner.ready).toBe(false);
    expect(sameHostUnreadableOwner.unknown).toContain("registered_elsewhere");

    // 4. Positive check: this Mac is unregistered (not another account) + another Mac of mine exists -> signing registration opens.
    const ownUnregisteredMac = callReadinessStepProgress(
      callReadiness(
        ready({
          verifyThisMacOwnership: true,
          signingDevice: { kind: "value", value: { local: deviceLocal({ root: null }), keys: [] } },
          hosts: [myOtherMac],
          localHost: {
            kind: "value",
            value: {
              status: macStatus({ registered: null, running: false, heartbeat: null }),
              ownership: { kind: "none" },
            },
          },
        })
      )
    );
    expect(ownUnregisteredMac.currentStep).toBe("not_signing_device");
  });

  it("MA9 High 4 (r2): locally stopped workd is host_offline even while server online grace flag is true", () => {
    const stoppedLocally = callReadiness(
      ready({
        hosts: [host({ online: true })],
        localHost: {
          kind: "value",
          value: {
            status: macStatus({ running: false, heartbeat: null }),
            ownership: { kind: "mine" },
            allowedTools: ["claude"],
          },
        },
      })
    );
    expect(stoppedLocally.ready).toBe(false);
    expect(stoppedLocally.remaining).toEqual(["host_offline"]);
    expect(stoppedLocally.first).toBe("host_offline");
  });

  it("Medium A (r2): unknown signing device blocks work-host registration instead of opening MA3", () => {
    for (const signingDevice of [
      { kind: "unknown" as const },
      { kind: "value" as const, value: { local: deviceLocal(), keys: undefined } },
    ]) {
      const readiness = callReadiness(
        ready({
          verifyThisMacOwnership: true,
          signingDevice,
          ...unregisteredMac(),
        })
      );
      expect(readiness.ready).toBe(false);
      expect(readiness.first).toBeNull();
      expect(readiness.unknown).toContain("not_signing_device");
      const progress = callReadinessStepProgress(readiness);
      expect(progress.currentStep).toBe("not_signing_device");
      expect(progress.steps.find((s) => s.step === "not_signing_device")?.status).toBe("unknown");
    }
  });
});

// 설정 카드와 어긋나지 않음 — 같은 표본을 카드가 쓰는 함수로도 잰다.
describe("the settings cards read the same samples the same way", () => {
  it("지시 서명: the card's bound / rebind (it calls signingDeviceState)", () => {
    const table: Array<[string, SigningDeviceLocal, DeviceKey[] | undefined, ReturnType<typeof signingDeviceState>]> = [
      ["bound", deviceLocal(), [rootRow()], "bound"],
      ["sign-in ended", deviceLocal(), [rootRow({ lineageLive: false })], "rebind"],
      ["no binding", deviceLocal({ root: null }), [rootRow()], "unregistered"],
      ["bound to another row", deviceLocal({ root: { keyId: "other" } }), [rootRow()], "unregistered"],
      ["no row", deviceLocal(), [], "unregistered"],
      ["unsigned build", deviceLocal({ support: "unsigned_build", root: null }), [], "unsupported"],
      ["list not read", deviceLocal(), undefined, "unknown"],
    ];
    for (const [name, local, keys, expected] of table) {
      expect(signingDeviceState(local, keys), name).toBe(expected);
      const result = callReadiness(ready({ signingDevice: { kind: "value", value: { local, keys } } }));
      const status = result.checks.find((check) => check.step === "not_signing_device")?.status;
      expect(status, name).toBe(expected === "bound" ? "done" : expected === "unknown" ? "unknown" : "missing");
    }
  });

  it("이 맥: each card state maps to one step", () => {
    const table: Array<[string, Partial<CallReadinessInput>, ReturnType<typeof thisMacState>["kind"], CallReadinessStep | null]> = [
      ["no sidecar", unregisteredMac({ sidecar: false }), "no_sidecar", "no_helper"],
      ["no adapter", ONE_MISSING[3]![1], "not_registered", "no_helper"],
      ["ready to register", unregisteredMac(), "not_registered", "host_not_registered"],
      [
        "another workspace",
        unregisteredMac({ registered: { hostId: HOST, workspaceId: "00000000-0000-7000-8000-0000000000ff", ownerMemberId: ME, serverUrl: ORIGIN } }, { kind: "orphan" }),
        "elsewhere",
        "registered_elsewhere",
      ],
      ["revoked", unregisteredMac({ registered: { hostId: HOST, workspaceId: WS, ownerMemberId: ME, serverUrl: ORIGIN }, running: true }), "revoked", "host_not_registered"],
      ["offline", ONE_MISSING[7]![1], "offline", "host_offline"],
      ["online", {}, "online", null],
    ];
    for (const [name, over, cardKind, step] of table) {
      const input = ready(over);
      if (input.localHost.kind !== "value") throw new Error(name);
      const registry = (input.hosts ?? []) as WorkHost[];
      expect(thisMacState(input.localHost.value.status, registry, WS, ORIGIN).kind, name).toBe(cardKind);
      expect(callReadiness(input).first, name).toBe(step);
    }
  });

  // 카드는 `thisMacState` 앞에서 `workHostOwnership`을 먼저 본다(unreadable · other · orphan이면 「지우기」만).
  // 판정은 부름이 실제로 갈 맥으로 잰다: 서버 목록에 내 실행 자리가 있으면 그 맥의 소유 기록은 부름을 막지
  // 않는다고 읽는다. 카드와 말이 다른 세 줄(서버 행이 있을 때)은 인계의 「planner가 정할 것」에 적었다.
  it("이 맥: the card's ownership gate, with and without a server row of mine", () => {
    const registered = { registered: { hostId: HOST, workspaceId: WS, ownerMemberId: ME, serverUrl: ORIGIN } };
    const owned = (kind: "other" | "orphan" | "unreadable", withRow: boolean): CallReadinessInput =>
      ready({
        hosts: withRow ? [host()] : [],
        localHost: {
          kind: "value",
          value: {
            status: macStatus(registered),
            ownership: kind === "other" ? { kind: "other", slot: 2 } : { kind },
            allowedTools: ["claude"],
          },
        },
      });
    const table: Array<[string, CallReadinessInput, CallReadinessStep | null]> = [
      ["other, no row of mine", owned("other", false), "registered_elsewhere"],
      ["orphan, no row of mine", owned("orphan", false), "registered_elsewhere"],
      ["unreadable, no row of mine", owned("unreadable", false), "host_not_registered"],
      // 카드와 다른 줄: 카드는 「다른 계정」 · 「지우기」를 보이고, 판정은 서버 행이 살아 있어 걸음이 없다.
      ["other, a live row of mine", owned("other", true), null],
      ["orphan, a live row of mine", owned("orphan", true), null],
      ["unreadable, a live row of mine", owned("unreadable", true), null],
    ];
    for (const [name, input, step] of table) {
      expect(callReadiness(input).first, name).toBe(step);
    }
  });
});

describe("Codex 전용 자리 (D24 8)", () => {
  const row = host({ capabilities: { codex_login: true }, lastSeenAtMs: 10 });
  const local = macStatus({ adapters: [{ key: "codex", executable: "codex-acp", found: true }] });
  const judge = (hosts: WorkHost[] | undefined, status = local) => callReadiness(ready({
    harness: "codex", verifyThisMacOwnership: true, hosts,
    localToolLogin: "logged_in",
    localHost: { kind: "value", value: { status, ownership: { kind: "mine" }, allowedTools: ["codex"] } },
  }));
  it("다른 맥과 기본 자리의 성공은 무시하고 내 온라인 기기의 보고만 본다", () => {
    const other = { ...row, id: OTHER };
    expect(judge([other, row]).ready).toBe(true);
    expect(judge([{ ...row, scope: "workspace" }]).ready).toBe(true);
    expect(judge([other, { ...row, capabilities: { codex_login: false } }]).remaining).toEqual(["tool_login"]);
    for (const hosts of [
      undefined, [other], [{ ...row, ownerMemberId: OTHER }], [{ ...row, workspaceId: OTHER }],
      [{ ...row, revokedAtMs: 5 }], [{ ...row, online: false }], [host()],
    ]) {
      const result = judge(hosts);
      expect(result.ready).toBe(false);
      expect(result.checks.find((check) => check.step === "tool_login")?.status).not.toBe("done");
    }
    expect(judge([row], { ...local, running: false }).unknown).toContain("tool_login");
  });
  it("로그인 뒤에는 lastSeenAtMs가 실제로 늘어난 참만 받는다", () => {
    const attempt = { hostId: HOST, after: 10, awaitingConfirmation: false };
    for (const lastSeenAtMs of [undefined, 9, 10]) {
      expect(codexHostLogin({ ...row, lastSeenAtMs }, attempt)).toBe("unknown");
    }
    expect(codexHostLogin({ ...row, lastSeenAtMs: 11 }, attempt)).toBe("logged_in");
    const missing = host({ capabilities: { codex_login: false }, lastSeenAtMs: 11 });
    expect(codexHostLogin(missing, attempt)).toBe("login_required");
    expect(codexHostLogin(missing, { ...attempt, awaitingConfirmation: true })).toBe("unknown");
  });
});
