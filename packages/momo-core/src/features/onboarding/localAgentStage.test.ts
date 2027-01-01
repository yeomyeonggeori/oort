import { describe, expect, it } from "vitest";
import enCatalog from "../../i18n/catalogs/en-US/onboarding.json";
import koCatalog from "../../i18n/catalogs/ko-KR/onboarding.json";
import jaCatalog from "../../i18n/catalogs/ja-JP/onboarding.json";
import zhHansCatalog from "../../i18n/catalogs/zh-Hans/onboarding.json";
import zhHantCatalog from "../../i18n/catalogs/zh-Hant/onboarding.json";
import esCatalog from "../../i18n/catalogs/es-419/onboarding.json";
import frCatalog from "../../i18n/catalogs/fr-FR/onboarding.json";
import { CALL_READINESS_STEPS } from "../auth/callReadiness";
import type { LocalToolProbe } from "../hostedAgents/detect";
import {
  ACP_ADAPTER_INSTALL_COMMAND,
  LOCAL_AGENT_STAGE_KEYS,
  installOnlyChipTone,
  isPersonalAgentServerBlockedError,
  localAgentAliasDialogTitle,
  localAgentHarnessRow,
  localAgentRowActionAria,
  memberCanConnectPersonalAgent,
  readinessErrorKey,
  readinessSceneCopy,
  resolveLocalAgentStageView,
} from "./localAgentStage";

const ALL_CATALOGS: Readonly<Record<string, Record<string, string>>> = {
  "ko-KR": koCatalog,
  "en-US": enCatalog,
  "ja-JP": jaCatalog,
  "zh-Hans": zhHansCatalog,
  "zh-Hant": zhHantCatalog,
  "es-419": esCatalog,
  "fr-FR": frCatalog,
};

const EMPTY_PROBES: LocalToolProbe[] = [
  { id: "claude", installed: false, auth: "unknown" },
  { id: "codex", installed: false, auth: "unknown" },
  { id: "grok", installed: false, auth: "unknown" },
  { id: "antigravity", installed: false, auth: "unknown" },
];

const MIXED_PROBES: LocalToolProbe[] = [
  { id: "claude", installed: true, auth: "needs_login" },
  { id: "codex", installed: true, auth: "logged_in" },
  { id: "grok", installed: false, auth: "unknown" },
  { id: "antigravity", installed: true, auth: "unknown" },
];

describe("첫 실행 내 컴퓨터의 에이전트 순수 모델 (#6616)", () => {
  it("브라우저 · 막아 둔 서버 · 권한 부족 · 설치 0개 · 일반 목록 다섯 상태를 서로 배타적으로 가른다", () => {
    expect(
      resolveLocalAgentStageView({
        isDesktop: false,
        canConnectPersonal: true,
        personalForbidden: false,
        serverBlocked: false,
        probes: null,
        scanning: false,
      })
    ).toBe("browser");

    expect(
      resolveLocalAgentStageView({
        isDesktop: true,
        canConnectPersonal: true,
        personalForbidden: false,
        serverBlocked: true,
        probes: MIXED_PROBES,
        scanning: false,
      })
    ).toBe("server-blocked");

    expect(
      resolveLocalAgentStageView({
        isDesktop: true,
        canConnectPersonal: false,
        personalForbidden: false,
        serverBlocked: false,
        probes: MIXED_PROBES,
        scanning: false,
      })
    ).toBe("forbidden");

    expect(
      resolveLocalAgentStageView({
        isDesktop: true,
        canConnectPersonal: true,
        personalForbidden: true,
        serverBlocked: false,
        probes: MIXED_PROBES,
        scanning: false,
      })
    ).toBe("forbidden");

    expect(
      resolveLocalAgentStageView({
        isDesktop: true,
        canConnectPersonal: true,
        personalForbidden: false,
        serverBlocked: false,
        probes: EMPTY_PROBES,
        scanning: false,
      })
    ).toBe("empty");

    // 스캔 중에는 아직 0개로 단정하지 않는다.
    expect(
      resolveLocalAgentStageView({
        isDesktop: true,
        canConnectPersonal: true,
        personalForbidden: false,
        serverBlocked: false,
        probes: EMPTY_PROBES,
        scanning: true,
      })
    ).toBe("tools");

    expect(
      resolveLocalAgentStageView({
        isDesktop: true,
        canConnectPersonal: true,
        personalForbidden: false,
        serverBlocked: false,
        probes: MIXED_PROBES,
        scanning: false,
      })
    ).toBe("tools");
  });

  it("활성 정식 멤버(owner · admin · member)만 개인 에이전트를 연결할 수 있다", () => {
    expect(memberCanConnectPersonalAgent({ kind: "human", role: "owner", status: "active" })).toBe(true);
    expect(memberCanConnectPersonalAgent({ kind: "human", role: "admin", status: "active" })).toBe(true);
    expect(memberCanConnectPersonalAgent({ kind: "human", role: "member", status: "active" })).toBe(true);
    expect(memberCanConnectPersonalAgent({ kind: "human", role: "guest", status: "active" })).toBe(false);
    expect(memberCanConnectPersonalAgent({ kind: "human", role: "member", status: "suspended" })).toBe(false);
    expect(memberCanConnectPersonalAgent({ kind: "agent", role: "member", status: "active" })).toBe(false);
    expect(memberCanConnectPersonalAgent(null)).toBe(true);
  });

  it("앞 두 도구의 상태 칩과 단추를 시안 12 L1 짝대로 만든다", () => {
    const needsLogin = localAgentHarnessRow({ pill: "login", connectedHandle: null });
    expect(needsLogin).toEqual({
      state: "needs_login",
      tone: "warn",
      status: { key: "onboarding.localAgent.statusNeedsLogin" },
      action: "login",
      actionKey: "myTools.card.login",
    });

    const loggedIn = localAgentHarnessRow({ pill: "ready", connectedHandle: null });
    expect(loggedIn).toEqual({
      state: "logged_in",
      tone: "ok",
      status: { key: "onboarding.localAgent.statusLoggedIn" },
      action: "connect",
      actionKey: "onboarding.localAgent.actionConnect",
    });

    const notFound = localAgentHarnessRow({ pill: "install", connectedHandle: null });
    expect(notFound).toEqual({
      state: "not_found",
      tone: "mute",
      status: { key: "onboarding.localAgent.statusNotFound" },
      action: "install",
      actionKey: "onboarding.localAgent.actionInstallGuide",
    });

    const unknown = localAgentHarnessRow({ pill: "recheck", connectedHandle: null });
    expect(unknown).toEqual({
      state: "unknown",
      tone: "warn",
      status: { key: "myTools.status.needsCheck" },
      action: "recheck",
      actionKey: "onboarding.localAgent.actionRecheck",
    });

    const checking = localAgentHarnessRow({ pill: "checking", connectedHandle: null });
    expect(checking.state).toBe("checking");
    expect(checking.action).toBeNull();

    const connected = localAgentHarnessRow({ pill: "ready", connectedHandle: "my-codex" });
    expect(connected).toEqual({
      state: "connected",
      tone: "ok",
      status: {
        key: "onboarding.localAgent.statusConnected",
        values: { handle: "my-codex" },
      },
      action: null,
      actionKey: null,
    });

    // High 4: 별칭이 있더라도 현재 도구 설치/로그인이 정상이 아니면 절대 connected가 아니다.
    const readyProgress = {
      steps: [],
      remainingCount: 0,
      totalSteps: 4,
      currentIndex: 4,
      currentStep: null,
      doneSteps: [],
      upcomingSteps: [],
      ready: true,
    } as const;
    expect(
      localAgentHarnessRow({ pill: "login", connectedHandle: "my-claude", readiness: readyProgress }).state
    ).toBe("needs_login");
    expect(
      localAgentHarnessRow({ pill: "recheck", connectedHandle: "my-claude", readiness: readyProgress }).state
    ).toBe("unknown");
    expect(
      localAgentHarnessRow({ pill: "install", connectedHandle: "my-claude", readiness: readyProgress }).state
    ).toBe("not_found");
    expect(
      localAgentHarnessRow({ pill: "checking", connectedHandle: "my-claude", readiness: readyProgress }).state
    ).toBe("checking");

    // Medium 3: 두 도구의 ACP 어댑터 설치 명령을 독립 리터럴로 대조한다.
    expect(ACP_ADAPTER_INSTALL_COMMAND.claude).toBe(
      "npm install -g @agentclientprotocol/claude-agent-acp"
    );
    expect(ACP_ADAPTER_INSTALL_COMMAND.codex).toBe(
      "npm install -g @agentclientprotocol/codex-acp"
    );

    // Medium C (r2): Codex(hostReportedLogin)는 별칭이 있고 설치돼 있으면 맥 기본 로그인 상태가
    // 바뀌어도(ready · login · recheck) 실행 자리 판정(이어서 하기)으로 일관되게 이어진다.
    const unreadyCodexProgress = {
      steps: [{ step: "tool_login" as const, status: "unknown" as const }],
      remainingCount: 1,
      totalSteps: 5,
      currentIndex: 5,
      currentStep: "tool_login" as const,
      doneSteps: [],
      upcomingSteps: [],
      ready: false,
    };
    for (const pill of ["ready", "login", "recheck"] as const) {
      const row = localAgentHarnessRow({
        pill,
        connectedHandle: "my-codex",
        readiness: unreadyCodexProgress,
        hostReportedLogin: true,
      });
      expect(row.state, `codex ${pill}`).toBe("steps_remaining");
      expect(row.action, `codex ${pill}`).toBe("resume");
    }
    expect(
      localAgentHarnessRow({
        pill: "login",
        connectedHandle: "my-codex",
        readiness: readyProgress,
        hostReportedLogin: true,
      }).state
    ).toBe("connected");
    expect(
      localAgentHarnessRow({
        pill: "install",
        connectedHandle: "my-codex",
        readiness: unreadyCodexProgress,
        hostReportedLogin: true,
      }).state
    ).toBe("not_found");
  });

  it("뒤 두 도구 칩 색과 서버 차단 오류 판별이 맞다", () => {
    expect(installOnlyChipTone("installed")).toBe("ok");
    expect(installOnlyChipTone("not-installed")).toBe("mute");
    expect(installOnlyChipTone("checking")).toBe("mute");

    expect(isPersonalAgentServerBlockedError(404, null)).toBe(true);
    expect(isPersonalAgentServerBlockedError(405, null)).toBe(true);
    expect(isPersonalAgentServerBlockedError(404, "personal_agent_not_found")).toBe(false);
    expect(isPersonalAgentServerBlockedError(409, "subscription_agents_disabled")).toBe(true);
    expect(isPersonalAgentServerBlockedError(403, "personal_agents_disabled")).toBe(true);
    expect(isPersonalAgentServerBlockedError(403, "forbidden")).toBe(false);

    expect(localAgentAliasDialogTitle("Codex")).toEqual({
      key: "onboarding.localAgent.aliasDialogTitle",
      values: { cli: "Codex" },
    });
    expect(localAgentRowActionAria("Claude Code", "로그인")).toEqual({
      key: "onboarding.localAgent.rowActionAria",
      values: { tool: "Claude Code", action: "로그인" },
    });
  });

  it("새로 추가한 onboarding.localAgent.* 사전 키가 7개 언어 장부에 모두 비어 있지 않게 들어 있다", () => {
    const localAgentKeys = Object.keys(koCatalog)
      .filter((key) => key.startsWith("onboarding.localAgent."))
      .sort();
    expect(localAgentKeys.length).toBeGreaterThanOrEqual(25);
    for (const key of Object.values(LOCAL_AGENT_STAGE_KEYS)) {
      if (key.startsWith("onboarding.localAgent.")) {
        expect(localAgentKeys).toContain(key);
      }
    }
    expect(Object.keys(ALL_CATALOGS)).toHaveLength(7);
    for (const [locale, catalog] of Object.entries(ALL_CATALOGS)) {
      for (const key of localAgentKeys) {
        const value = catalog[key];
        expect(value?.trim().length, `${locale}:${key}`).toBeGreaterThan(0);
        expect(value, `${locale}:${key} em-dash`).not.toMatch(/[—–]/);
        if (locale !== "ko-KR") {
          expect(value, `${locale}:${key} hangul`).not.toMatch(/[가-힣]/);
        }
      }
    }
  });
});

describe("남은 걸음을 한 장면으로 말하기 (#8091)", () => {
  const base = { relink: false, needsPassword: true, hostStopped: false, timedOut: false, canCheckToolProfile: true };
  const title = (step: (typeof CALL_READINESS_STEPS)[number] | null, over = {}) =>
    koCatalog[readinessSceneCopy({ step, unknown: false, ...base, ...over }).title as keyof typeof koCatalog];

  it("걸음마다 지금 할 것 하나만 말한다", () => {
    expect(title("not_signing_device")).toBe("이 맥을 내 기기로 등록해요");
    expect(title("not_signing_device", { relink: true })).toBe("이 맥을 다시 연결해요");
    expect(title("host_not_registered")).toBe("이 맥에서 답하게 할까요?");
    expect(title("no_question_folder")).toBe("준비하고 있어요");
    expect(title("host_offline")).toBe("준비하고 있어요");
    expect(title("host_offline", { hostStopped: true })).toBe("이 맥에서 답하기가 꺼져 있어요");
    expect(title("tool_profile_disabled")).toBe("관리자가 이 도구를 꺼 뒀어요");
    expect(title("registered_elsewhere")).toBe("이 맥은 다른 계정이 쓰고 있어요.");
  });

  it("읽지 못한 걸음은 어느 것이든 확인하지 못했다고 말한다(D24)", () => {
    for (const step of [null, ...CALL_READINESS_STEPS]) {
      for (const canCheckToolProfile of [true, false]) {
        expect(title(step, { unknown: true, canCheckToolProfile }), String(step)).toMatch(/확인하지 못했어요$/);
      }
    }
  });

  it("이 장의 말에는 안쪽 낱말이 없고 일곱 언어의 키가 같다", () => {
    const keys = Object.keys(koCatalog).filter((key) => /^onboarding\.(readiness|agentConnect)\.|\.aliasDialog/.test(key));
    for (const key of keys) {
      expect(koCatalog[key as keyof typeof koCatalog], key).not.toMatch(/지시 서명|서명 기기|작업 호스트|실행 자리|별칭|어댑터/);
      for (const [locale, catalog] of Object.entries(ALL_CATALOGS)) expect(catalog[key], `${locale}:${key}`).toBeTruthy();
    }
  });

  it("등록 오류도 쉬운 말로 바꾸고, 이미 쉬운 말은 그대로 둔다", () => {
    expect(readinessErrorKey("settings.thisMac.errorDefault")).toBe("onboarding.readiness.errRegister");
    expect(readinessErrorKey("auth.deviceKey.hostPinnedOther")).toBe("onboarding.readiness.errPinned");
    expect(readinessErrorKey("auth.deviceKey.serverPasswordRequired")).toBe("auth.deviceKey.serverPasswordRequired");
  });
});
