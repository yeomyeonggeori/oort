// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { HashRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { waitFor as rtlWaitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readComposedTokensCss } from "../../../scripts/lib/cssSource.mjs";
import type { RosterMember } from "@momo/core/lib/api";
import { fetchRoster, listChannels } from "@momo/core/lib/api";
import {
  INSTALL_ONLY_TOOL_SPECS,
  MY_TOOLS_RESCAN_KEYS,
} from "@momo/core/features/ai/localTools";
import type { PersonalAgentSummary } from "@momo/core/features/ai/harnessCard";
import {
  LOCAL_AGENT_COMMAND_ID,
  LOCAL_AGENT_REENTRY_PATH,
  visibleCommands,
} from "@momo/core/features/commands/registry";
import {
  createHostedConnection,
  listHostedConnections,
} from "@momo/core/features/hostedAgents/api";
import { firstMentionDraft } from "@momo/core/features/hostedAgents/firstMention";
import type { LocalToolProbe } from "@momo/core/features/hostedAgents/detect";
import { HARNESS_INSTALL_URL } from "@momo/core/features/onboarding/aiConnect";
import { LOCAL_AGENT_STAGE_KEYS } from "@momo/core/features/onboarding/localAgentStage";
import { fetchProviderLink, fetchWorkspace } from "@momo/core/features/settings/api";
import type { PlainMessageKey } from "@momo/core/i18n";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { clearAllDrafts, readDraft } from "@/features/chat/draftStore";
import { PersonalAgentError } from "@/features/aiHub/tools/personalAgentPort";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { desktopPty, detectLocalTools, openExternalUrl } from "@/lib/tauri";
import { koreanLocale } from "@/testing/koLocale";
import { FirstAgentStage } from "./FirstAgentStage";
import {
  clearAllFirstAgentMarkers,
  firstAgentIsPending,
  markFirstAgentPending,
  readFirstAgentMarker,
  takeFirstAgentResumeHash,
} from "./firstAgentStore";
import { decideFirstRunForSession, settleKickoffHold } from "./firstRunGate";
import { openAiConnectReentry } from "./aiConnectReentry";
import {
  OnboardingFlowSlotContext,
  type OnboardingFlowSlot,
  type OnboardingStepActions,
} from "./onboardingFlowSlot";

const koLocale = await koreanLocale();
const koText = (key: PlainMessageKey): string => koLocale.service.formatMessage(key);

const envSlot = vi.hoisted(() => ({ desktop: true }));
const offlineSlot = vi.hoisted(() => ({ current: false }));
const poseSlot = vi.hoisted(() => ({ current: null as string | null }));
const requestLog = vi.hoisted(() => [] as string[]);

vi.mock("./firstAgent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./firstAgent")>();
  return {
    ...actual,
    readFirstAgentCapturePoseFromLocation: () =>
      actual.parseFirstAgentCapturePose(poseSlot.current),
  };
});

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    isDesktop: () => envSlot.desktop,
    detectLocalTools: vi.fn(),
    detectLocalHarnesses: vi.fn(),
    openExternalUrl: vi.fn(async () => true),
    openTerminalApp: vi.fn(async () => true),
    desktopPty: {
      spawn: vi.fn(async () => {
        throw new Error("local terminal unavailable");
      }),
      write: vi.fn(async () => undefined),
      resize: vi.fn(async () => undefined),
      kill: vi.fn(async () => undefined),
      ack: vi.fn(async () => undefined),
    },
  };
});

vi.mock("@momo/core/features/hostedAgents/api", () => ({
  listHostedConnections: vi.fn(async () => {
    requestLog.push("GET /hosted-agent-connections");
    return { connections: [] };
  }),
  getHostedConnection: vi.fn(),
  createHostedConnection: vi.fn(async () => {
    requestLog.push("POST /hosted-agent-connections");
    throw new Error("unexpected hosted connection create");
  }),
  regenerateHostedPairing: vi.fn(),
  confirmHostedConnection: vi.fn(),
  disconnectHostedConnection: vi.fn(),
  acknowledgeHostedCleanupArtifact: vi.fn(),
  completeHostedDisconnect: vi.fn(),
  registerHostedDoorbell: vi.fn(),
  unregisterHostedDoorbell: vi.fn(),
}));

vi.mock("@momo/core/features/settings/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/settings/api")>();
  return {
    ...actual,
    fetchProviderLink: vi.fn(async () => {
      requestLog.push("GET /provider/link");
      return {
        schema: "momo.provider_link.v0",
        configured: false,
        source: "none",
        mode: "external-hermes",
        baseUrl: "",
        endpointLabel: "",
        bearerConfigured: false,
        availability: "unknown",
        keyConfigured: false,
        diagnostics: [],
      };
    }),
    fetchWorkspace: vi.fn(),
  };
});

vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return {
    ...actual,
    fetchRoster: vi.fn(),
    listChannels: vi.fn(),
  };
});

const personalPort = vi.hoisted(() => ({
  list: vi.fn(),
  enable: vi.fn(),
  disable: vi.fn(),
}));

vi.mock("@/features/aiHub/tools/personalAgentPort", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/aiHub/tools/personalAgentPort")>();
  return {
    ...actual,
    createPersonalAgentPort: () => personalPort,
  };
});

vi.mock("@/features/common/useOffline", () => ({
  useOffline: () => offlineSlot.current,
}));

const WS = "00000000-0000-7000-8000-000000000001";
const MEMBER_ID = "00000000-0000-7000-8000-000000000101";
const GENERAL_ID = "00000000-0000-7000-8000-000000000201";

function makeMember(role: RosterMember["role"]): RosterMember {
  return {
    id: MEMBER_ID,
    workspaceId: WS,
    kind: "human",
    status: "active",
    displayName: role === "owner" ? "운영자 계정" : "초대 멤버",
    handle: role === "owner" ? "operator" : "member1",
    role,
    channelCount: 1,
    channelIds: [GENERAL_ID],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  };
}

function makeWorkspace(subscriptionAgentsEnabled: boolean) {
  return {
    id: WS,
    slug: "team",
    name: "팀 공간",
    updatedAtMs: 0,
    roleLabels: {},
    welcomeAgentMemberId: null,
    welcomePrompt: "",
    subscriptionAgentsEnabled,
  };
}

const PROBES_MIXED: LocalToolProbe[] = [
  { id: "claude", installed: true, auth: "needs_login" },
  { id: "codex", installed: true, auth: "logged_in" },
  { id: "grok", installed: false, auth: "unknown" },
  { id: "antigravity", installed: true, auth: "unknown" },
];

const PROBES_EMPTY: LocalToolProbe[] = [
  { id: "claude", installed: false, auth: "unknown" },
  { id: "codex", installed: false, auth: "unknown" },
  { id: "grok", installed: false, auth: "unknown" },
  { id: "antigravity", installed: false, auth: "unknown" },
];

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};

let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;

function sessionValue(role: RosterMember["role"]): SessionContextValue {
  const member = makeMember(role);
  return {
    session: {
      accessToken: "access",
      refreshToken: "refresh",
      member: {
        id: member.id,
        workspaceId: member.workspaceId,
        kind: member.kind,
        displayName: member.displayName,
        handle: member.handle,
      },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };
}

function mountStage(options: {
  role?: RosterMember["role"];
  mode?: "onboarding" | "reentry";
  reentryFrom?: "agents" | "settings";
  onContinue?: () => void;
  onSkip?: () => void;
  /** 들어온 뒤 온보딩 틀 안에 세운다(#6816). */
  flowSlot?: OnboardingFlowSlot;
} = {}): { host: HTMLElement; onContinue: ReturnType<typeof vi.fn>; unmount: () => void } {
  const role = options.role ?? "owner";
  const onContinue = vi.fn(options.onContinue ?? (() => undefined));
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 0, refetchOnWindowFocus: false },
    },
  });
  const host = document.createElement("div");
  document.body.append(host);
  mountedHost = host;
  mountedRoot = createRoot(host);
  const tree: ReactElement = (
    <LocaleProvider locale={koLocale}>
      <QueryClientProvider client={queryClient}>
        <SessionProvider value={sessionValue(role)}>
          <HashRouter>
            <OnboardingFlowSlotContext.Provider value={options.flowSlot ?? null}>
              <FirstAgentStage
                onContinue={onContinue}
                onSkip={options.onSkip}
                mode={options.mode ?? "onboarding"}
                reentryFrom={options.reentryFrom ?? "agents"}
              />
            </OnboardingFlowSlotContext.Provider>
          </HashRouter>
        </SessionProvider>
      </QueryClientProvider>
    </LocaleProvider>
  );
  act(() => {
    mountedRoot?.render(tree);
  });
  return {
    host,
    onContinue,
    unmount: () => {
      act(() => mountedRoot?.unmount());
      mountedRoot = null;
      host.remove();
      mountedHost = null;
    },
  };
}

function setNativeInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function waitFor(check: () => boolean, label: string): Promise<void> {
  await rtlWaitFor(
    () => {
      if (!check()) throw new Error(`waitFor ${label}`);
    },
    { timeout: 5000 }
  );
}

function assertExclusiveStateMarker(
  expected: "browser" | "server-blocked" | "forbidden" | "empty"
): void {
  const all = ["browser", "server-blocked", "forbidden", "empty"] as const;
  for (const state of all) {
    const count = document.querySelectorAll(`[data-testid="local-agent-state-${state}"]`).length;
    expect(count, `expected=${expected} state=${state}`).toBe(state === expected ? 1 : 0);
  }
}

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  HTMLElement.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  envSlot.desktop = true;
  offlineSlot.current = false;
  poseSlot.current = null;
  requestLog.length = 0;
  window.history.replaceState(null, "", "/");
  clearAllFirstAgentMarkers();
  clearAllDrafts();
  settleKickoffHold();

  vi.mocked(detectLocalTools).mockReset();
  vi.mocked(detectLocalTools).mockResolvedValue(PROBES_MIXED);
  vi.mocked(openExternalUrl).mockClear();
  vi.mocked(listHostedConnections).mockClear();
  vi.mocked(createHostedConnection).mockClear();
  vi.mocked(fetchProviderLink).mockClear();
  vi.mocked(desktopPty.spawn).mockClear();

  vi.mocked(fetchWorkspace).mockReset();
  vi.mocked(fetchWorkspace).mockImplementation(async () => {
    requestLog.push(`GET /v1/workspaces/${WS}`);
    return makeWorkspace(true);
  });

  vi.mocked(fetchRoster).mockReset();
  vi.mocked(fetchRoster).mockImplementation(async () => {
    requestLog.push(`GET /v1/workspaces/${WS}/members`);
    return [makeMember("owner")];
  });

  vi.mocked(listChannels).mockReset();
  vi.mocked(listChannels).mockImplementation(async () => {
    requestLog.push(`GET /v1/workspaces/${WS}/channels`);
    return [
      { id: GENERAL_ID, workspaceId: WS, name: "general", kind: "public", muted: false },
    ];
  });

  personalPort.list.mockReset();
  personalPort.list.mockImplementation(async () => {
    requestLog.push(`GET /v1/workspaces/${WS}/personal-agents`);
    return { state: "ok", agents: [] };
  });
  personalPort.enable.mockReset();
  personalPort.disable.mockReset();
});

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  mountedHost?.remove();
  mountedHost = null;
});

describe("첫 실행 「내 컴퓨터의 에이전트」 (시안 12 L1 · #6616)", () => {
  for (const role of ["owner", "member"] as const) {
    it(`${role} 역할 · 길 ①: 설치 안내 → 공식 로그인 → 별칭 → 계속을 끝까지 마친다`, async () => {
      const roster: RosterMember[] = [makeMember(role)];
      const savedAgents: PersonalAgentSummary[] = [];
      let currentProbes: LocalToolProbe[] = [
        { id: "codex", installed: false, auth: "unknown" },
        { id: "claude", installed: true, auth: "needs_login" },
        { id: "grok", installed: false, auth: "unknown" },
        { id: "antigravity", installed: false, auth: "unknown" },
      ];
      vi.mocked(fetchRoster).mockImplementation(async () => {
        requestLog.push(`GET /v1/workspaces/${WS}/members`);
        return [...roster];
      });
      vi.mocked(detectLocalTools).mockImplementation(async () => currentProbes);
      personalPort.list.mockImplementation(async () => {
        requestLog.push(`GET /v1/workspaces/${WS}/personal-agents`);
        return { state: "ok", agents: [...savedAgents] };
      });
      personalPort.enable.mockImplementation(async (harness, alias) => {
        requestLog.push(`POST /v1/workspaces/${WS}/personal-agents`);
        const created: PersonalAgentSummary = {
          id: "019f9a01-0000-7000-8000-000000000777",
          handle: alias,
          displayName: alias,
          harness,
          enabled: true,
          label: "개인",
        };
        savedAgents.push(created);
        roster.push({
          id: created.id,
          workspaceId: WS,
          kind: "agent",
          status: "active",
          displayName: created.displayName,
          handle: created.handle,
          role: "member",
          channelCount: 0,
          channelIds: [],
          capabilities: [],
          createdAtMs: 0,
          updatedAtMs: 0,
        });
        return created;
      });

      const { onContinue } = mountStage({ role });

      await waitFor(
        () =>
          document.querySelector('[data-testid="local-agent-action-codex"]')?.getAttribute("data-action") ===
          "install",
        "initial probes rendered"
      );

      // ① 미설치 도구(Codex): 설치 안내 열기.
      act(() => {
        document.querySelector<HTMLButtonElement>('[data-testid="local-agent-action-codex"]')?.click();
      });
      expect(openExternalUrl).toHaveBeenCalledWith(HARNESS_INSTALL_URL.codex);

      // ② 로그인 필요 도구(Claude Code): 공식 로그인 창 열기.
      expect(document.querySelector('[data-testid="local-agent-chip-claude"]')?.textContent).toBe(
        koText("onboarding.localAgent.statusNeedsLogin")
      );
      act(() => {
        document.querySelector<HTMLButtonElement>('[data-testid="local-agent-action-claude"]')?.click();
      });
      await waitFor(
        () => document.querySelector('[data-testid="harness-login-dialog"]') !== null,
        "official login dialog open"
      );
      await waitFor(
        () =>
          document.querySelector('[data-testid="harness-login-close"]') !== null ||
          document.querySelector('[data-testid="harness-login-cancel"]') !== null,
        "login dialog action ready"
      );

      // 로그인 완료 후 상태 갱신(다시 찾기).
      currentProbes = [
        { id: "codex", installed: false, auth: "unknown" },
        { id: "claude", installed: true, auth: "logged_in" },
        { id: "grok", installed: false, auth: "unknown" },
        { id: "antigravity", installed: false, auth: "unknown" },
      ];
      act(() => {
        (
          document.querySelector<HTMLButtonElement>('[data-testid="harness-login-close"]') ??
          document.querySelector<HTMLButtonElement>('[data-testid="harness-login-cancel"]')
        )?.click();
      });
      await waitFor(
        () => document.querySelector('[data-testid="harness-login-dialog"]') === null,
        "login dialog closed"
      );
      act(() => {
        document.querySelector<HTMLButtonElement>('[data-testid="local-agent-rescan"]')?.click();
      });
      await waitFor(
        () =>
          document.querySelector('[data-testid="local-agent-action-claude"]')?.getAttribute("data-action") ===
          "connect",
        "claude logged in"
      );
      expect(document.querySelector('[data-testid="local-agent-chip-claude"]')?.textContent).toBe(
        koText("onboarding.localAgent.statusLoggedIn")
      );

      // ③ 찾기 · 로그인만으로는 멤버 수 변화 0 · 등록 호출 0.
      expect(personalPort.enable).toHaveBeenCalledTimes(0);
      expect(roster).toHaveLength(1);

      // ④ 연결 → 별칭 등록 창 → 별칭 입력 후 확인 → 멤버 수 +1.
      act(() => {
        document.querySelector<HTMLButtonElement>('[data-testid="local-agent-action-claude"]')?.click();
      });
      await waitFor(
        () => document.querySelector('[data-testid="local-agent-alias-dialog"]') !== null,
        "alias dialog open"
      );
      const aliasInput = document.querySelector<HTMLInputElement>('[data-testid="local-agent-alias-input"]');
      if (!aliasInput) throw new Error("missing alias input");
      const chosenAlias = role === "owner" ? "op-claude" : "mem-claude";
      act(() => {
        setNativeInputValue(aliasInput, chosenAlias);
      });
      act(() => {
        document.querySelector<HTMLButtonElement>('[data-testid="local-agent-alias-confirm"]')?.click();
      });

      await waitFor(
        () => document.querySelector('[data-testid="local-agent-alias-dialog"]') === null,
        "alias dialog closed after enable"
      );
      expect(personalPort.enable).toHaveBeenCalledTimes(1);
      expect(personalPort.enable).toHaveBeenCalledWith("claude_code", chosenAlias);
      expect(roster).toHaveLength(2);
      expect(document.querySelector('[data-testid="local-agent-chip-claude"]')?.textContent).toContain(
        `@${chosenAlias}`
      );

      // ⑤ 계속 → 완료 마커 · 초안 씨앗 · 다음 화면.
      act(() => {
        document.querySelector<HTMLButtonElement>('[data-testid="first-agent-continue"]')?.click();
      });
      expect(onContinue).toHaveBeenCalledTimes(1);
      expect(readFirstAgentMarker(WS)).toBe("done");
      expect(readDraft(WS, GENERAL_ID)).toBe(firstMentionDraft(chosenAlias));
      expect(takeFirstAgentResumeHash()).toBe(`#/c/${GENERAL_ID}`);
    });

    it(`${role} 역할 · 길 ②: 건너뛰기 → 다음 실행 미차단 → ⌘K 재진입으로 같은 단계를 다시 연다`, async () => {
      vi.mocked(fetchRoster).mockImplementation(async () => [makeMember(role)]);
      markFirstAgentPending(WS);
      expect(firstAgentIsPending(WS)).toBe(true);
      expect(decideFirstRunForSession({ workspaceId: WS })).toBe("first-agent");

      const firstRun = mountStage({ role, mode: "onboarding" });
      await waitFor(
        () => document.querySelector('[data-testid="local-agent-state-tools"]') !== null,
        "tools stage ready"
      );

      act(() => {
        document.querySelector<HTMLButtonElement>('[data-testid="first-agent-skip"]')?.click();
      });
      expect(firstRun.onContinue).toHaveBeenCalledTimes(1);
      expect(readFirstAgentMarker(WS)).toBe("skipped");
      expect(takeFirstAgentResumeHash()).toBe(`#/c/${GENERAL_ID}`);
      firstRun.unmount();

      // 다음 실행에서도 건너뜀 기억 때문에 이 단계가 다시 막아서지 않는다.
      markFirstAgentPending(WS);
      expect(firstAgentIsPending(WS)).toBe(false);
      expect(decideFirstRunForSession({ workspaceId: WS })).toBe("app");

      // ⌘K 재진입 명령으로 같은 단계로 다시 들어온다.
      const commands = visibleCommands({
        showDrafts: true,
        canCreateChannel: true,
        isSurfaceProvided: () => true,
        agents: [],
        canOpenLocalCard: () => false,
      });
      const reentryCmd = commands.find((cmd) => cmd.id === LOCAL_AGENT_COMMAND_ID);
      expect(reentryCmd).toBeDefined();
      const navigated: string[] = [];
      const cmdResult = reentryCmd!.run({
        navigate: (path) => navigated.push(path),
        openCreateChannel: () => undefined,
        openAgentProfile: () => undefined,
        openLocalCard: () => false,
        session: { memberId: MEMBER_ID },
        workspaceId: WS,
      });
      expect(navigated).toEqual([LOCAL_AGENT_REENTRY_PATH]);
      expect(cmdResult.closesSurface).toBe(true);

      openAiConnectReentry("agents");
      const reentryRun = mountStage({ role, mode: "reentry", reentryFrom: "agents" });
      await waitFor(
        () => document.querySelector('[data-testid="local-agent-state-tools"]') !== null,
        "reentry tools stage ready"
      );
      expect(document.querySelector('[data-testid="first-agent-heading"]')?.textContent).toBe(
        koText(LOCAL_AGENT_STAGE_KEYS.title)
      );
      expect(document.querySelector('[data-testid="first-agent-skip"]')?.textContent).toBe(
        koText(LOCAL_AGENT_STAGE_KEYS.close)
      );
      // 재진입 닫기는 first-run 마커를 바꾸지 않는다.
      act(() => {
        document.querySelector<HTMLButtonElement>('[data-testid="first-agent-skip"]')?.click();
      });
      expect(reentryRun.onContinue).toHaveBeenCalledTimes(1);
      expect(readFirstAgentMarker(WS)).toBe("skipped");
    });
  }

  it("네 경우(브라우저 · 막아 둔 서버 · 권한 부족 · 설치 0개)의 화면 표식이 서로 배타적이다", async () => {
    // 1) 브라우저
    envSlot.desktop = false;
    const browserRun = mountStage({ role: "member" });
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-state-browser"]') !== null,
      "browser state"
    );
    assertExclusiveStateMarker("browser");
    expect(document.body.textContent).toContain(koText(LOCAL_AGENT_STAGE_KEYS.browserTitle));
    expect(document.body.textContent).toContain(koText(LOCAL_AGENT_STAGE_KEYS.browserDetail));
    expect(detectLocalTools).toHaveBeenCalledTimes(0);
    browserRun.unmount();

    // 2) 막아 둔 서버 (workspace.subscriptionAgentsEnabled === false)
    envSlot.desktop = true;
    vi.mocked(fetchWorkspace).mockResolvedValueOnce(makeWorkspace(false));
    const blockedRun = mountStage({ role: "owner" });
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-state-server-blocked"]') !== null,
      "server-blocked state"
    );
    assertExclusiveStateMarker("server-blocked");
    expect(document.body.textContent).toContain(koText(LOCAL_AGENT_STAGE_KEYS.serverBlockedTitle));
    blockedRun.unmount();

    // 3) 권한 부족 (guest 역할 및 403 응답)
    vi.mocked(fetchWorkspace).mockResolvedValueOnce(makeWorkspace(true));
    vi.mocked(fetchRoster).mockResolvedValueOnce([makeMember("guest")]);
    personalPort.list.mockResolvedValueOnce({ state: "forbidden" });
    const forbiddenRun = mountStage({ role: "guest" });
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-state-forbidden"]') !== null,
      "forbidden state"
    );
    assertExclusiveStateMarker("forbidden");
    expect(document.body.textContent).toContain(koText(LOCAL_AGENT_STAGE_KEYS.forbiddenTitle));
    forbiddenRun.unmount();

    // 4) 설치 0개
    vi.mocked(fetchWorkspace).mockResolvedValueOnce(makeWorkspace(true));
    vi.mocked(fetchRoster).mockResolvedValueOnce([makeMember("member")]);
    personalPort.list.mockResolvedValueOnce({ state: "ok", agents: [] });
    vi.mocked(detectLocalTools).mockResolvedValueOnce(PROBES_EMPTY);
    const emptyRun = mountStage({ role: "member" });
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-state-empty"]') !== null,
      "empty state"
    );
    assertExclusiveStateMarker("empty");
    expect(document.querySelector('[data-testid="local-agent-empty-hint"]')?.textContent).toBe(
      koText(LOCAL_AGENT_STAGE_KEYS.emptyHint)
    );
    expect(document.querySelector('[data-testid="local-agent-action-claude"]')?.textContent).toBe(
      koText("onboarding.localAgent.actionInstallGuide")
    );
    expect(document.querySelector('[data-testid="local-agent-action-codex"]')?.textContent).toBe(
      koText("onboarding.localAgent.actionInstallGuide")
    );
    expect(document.querySelector('[data-testid="local-agent-guide-grok"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="local-agent-guide-antigravity"]')).not.toBeNull();
    emptyRun.unmount();
  });

  it("일반 멤버의 화면에서 관리자 전용 조회가 0건이다", async () => {
    vi.mocked(fetchRoster).mockImplementation(async () => {
      requestLog.push(`GET /v1/workspaces/${WS}/members`);
      return [makeMember("member")];
    });
    mountStage({ role: "member" });
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-state-tools"]') !== null,
      "member tools stage"
    );
    expect(listHostedConnections).not.toHaveBeenCalled();
    expect(createHostedConnection).not.toHaveBeenCalled();
    expect(fetchProviderLink).not.toHaveBeenCalled();
    for (const entry of requestLog) {
      expect(entry).not.toContain("hosted-agent-connections");
      expect(entry).not.toContain("provider/link");
      expect(entry).not.toContain("subscription-agents");
    }
  });

  it("뒤 두 도구(Grok Build · Antigravity)는 로그인 검사 · 로그인 단추 0이고 화면과 요청에 경로 · 버전 · 계정 · 토큰이 0글자다", async () => {
    const enablePayloads: unknown[][] = [];
    personalPort.enable.mockImplementation(async (...args: unknown[]) => {
      enablePayloads.push(args);
      return {
        id: "019f9a01-0000-7000-8000-000000000888",
        handle: String(args[1]),
        displayName: String(args[1]),
        harness: args[0] as "claude_code" | "codex",
        enabled: true,
        label: "개인",
      };
    });

    mountStage({ role: "member" });
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-tool-antigravity"]') !== null,
      "all 4 tools mounted"
    );

    const grokRow = document.querySelector('[data-testid="local-agent-tool-grok"]');
    const antigravityRow = document.querySelector('[data-testid="local-agent-tool-antigravity"]');
    expect(grokRow).not.toBeNull();
    expect(antigravityRow).not.toBeNull();

    // 뒤 두 도구에는 로그인 단추 0 · 별칭 연결 단추 0.
    expect(grokRow?.querySelector('[data-action="login"]')).toBeNull();
    expect(antigravityRow?.querySelector('[data-action="login"]')).toBeNull();
    expect(grokRow?.querySelector('[data-action="connect"]')).toBeNull();
    expect(antigravityRow?.querySelector('[data-action="connect"]')).toBeNull();
    expect(grokRow?.textContent).not.toContain("로그인 필요");
    expect(antigravityRow?.textContent).not.toContain("로그인 필요");
    expect(grokRow?.querySelector('[data-testid="local-agent-guide-grok"]')?.textContent).toBe(
      koText(INSTALL_ONLY_TOOL_SPECS.grok.guideLabelKey)
    );
    expect(antigravityRow?.querySelector('[data-testid="local-agent-guide-antigravity"]')?.textContent).toBe(
      koText(INSTALL_ONLY_TOOL_SPECS.antigravity.guideLabelKey)
    );
    // 증보 A1: 넷째 줄에서 API 키 안내가 빠졌다.
    expect(antigravityRow?.textContent).not.toContain("API 키");
    expect(antigravityRow?.textContent).not.toContain("Gemini");

    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="local-agent-guide-antigravity"]')?.click();
    });
    expect(openExternalUrl).toHaveBeenCalledWith(INSTALL_ONLY_TOOL_SPECS.antigravity.guideUrl);
    expect(desktopPty.spawn).not.toHaveBeenCalled();

    // 별칭 등록을 마쳐도 요청 본문에는 harness · alias만 가고 구독 정보 · 토큰 · 경로 · 버전은 0글자다.
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="local-agent-action-codex"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-alias-dialog"]') !== null,
      "alias dialog"
    );
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="local-agent-alias-confirm"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-alias-dialog"]') === null,
      "alias confirmed"
    );

    const domText = document.body.textContent ?? "";
    const reqJson = JSON.stringify(enablePayloads);
    for (const forbidden of [
      "/usr/",
      "/opt/",
      "판 확인 전",
      "sk-ant-",
      "oauth_creds",
      "@example.",
      "accessToken",
      "refreshToken",
    ]) {
      expect(domText, `DOM leaks ${forbidden}`).not.toContain(forbidden);
      expect(reqJson, `request leaks ${forbidden}`).not.toContain(forbidden);
    }
    expect(enablePayloads).toEqual([["codex", "member1-codex"]]);
  });

  it("도구 감지 및 별칭 창 취소 상태에서는 등록 호출 0이고, 팀 AI 키 칸이 0이며, 주 단추는 계속 1개뿐이다", async () => {
    const { unmount } = mountStage({ role: "owner" });
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-state-tools"]') !== null,
      "tools ready"
    );

    // 팀 AI 키 · 팀 설정 입력 칸 0.
    const stage = document.querySelector('[data-testid="first-agent-stage"]');
    if (!stage) throw new Error("missing stage");
    expect(stage.querySelectorAll("input, textarea, select")).toHaveLength(0);
    expect(stage.textContent).not.toContain("팀 API 키");
    expect(stage.textContent).not.toContain("OpenAI 호환");

    // 알림 띠 · 도움말 · 다시 찾기 존재.
    expect(stage.querySelector('[data-testid="local-agent-privacy-note"]')?.textContent).toBe(
      koText(LOCAL_AGENT_STAGE_KEYS.privacyNote)
    );
    expect(stage.querySelector('[data-testid="local-agent-login-help"]')?.textContent).toBe(
      koText(LOCAL_AGENT_STAGE_KEYS.loginHelp)
    );
    expect(stage.querySelector('[data-testid="local-agent-rescan"]')?.textContent).toContain(
      koText(MY_TOOLS_RESCAN_KEYS.button)
    );

    // 주 단추(bg-primary)는 「계속」 하나뿐이다.
    const primaryButtons = [...stage.querySelectorAll("button")].filter((btn) =>
      btn.className.includes("bg-primary")
    );
    expect(primaryButtons).toHaveLength(1);
    expect(primaryButtons[0]?.getAttribute("data-testid")).toBe("first-agent-continue");

    // 별칭 창을 열었다 취소하면 등록 호출 0.
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="local-agent-action-codex"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-alias-dialog"]') !== null,
      "alias open"
    );
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="local-agent-alias-cancel"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-alias-dialog"]') === null,
      "alias cancelled"
    );
    expect(personalPort.enable).toHaveBeenCalledTimes(0);

    // 서버가 쓰기 중 차단(409 subscription_agents_disabled)을 돌려주면 막아 둔 서버 화면으로 전환된다.
    personalPort.enable.mockRejectedValueOnce(
      new PersonalAgentError(409, "subscription_agents_disabled")
    );
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="local-agent-action-codex"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-alias-dialog"]') !== null,
      "alias reopen"
    );
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="local-agent-alias-confirm"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-state-server-blocked"]') !== null,
      "switched to server-blocked"
    );
    assertExclusiveStateMarker("server-blocked");
    unmount();
  });

  it("시안 12 L1 기하 토큰(제목 17/600 · 줄 바닥 52 · 아이콘 36 · 칩 높이 20 · 알림 띠 반경 14)과 아이콘 규율을 지킨다", () => {
    const tokensCss = readComposedTokensCss();
    expect(tokensCss).toMatch(/\.local-agent-title\s*\{[^}]*font-size:\s*var\(--text-title\);[^}]*font-weight:\s*600;/s);
    expect(tokensCss).toMatch(/\.local-agent-tile\s*\{[^}]*inline-size:\s*36px;[^}]*block-size:\s*36px;[^}]*border-radius:\s*var\(--radius-md\);/s);
    expect(tokensCss).toMatch(/\.local-agent-row\s*\{[^}]*min-block-size:\s*52px;[^}]*padding:\s*8px 14px;/s);
    expect(tokensCss).toMatch(/\.local-agent-chip\s*\{[^}]*block-size:\s*20px;[^}]*border-radius:\s*var\(--radius-md\);[^}]*font-size:\s*var\(--text-meta\);[^}]*font-weight:\s*500;/s);
    expect(tokensCss).toMatch(/\.local-agent-note\s*\{[^}]*padding:\s*10px 12px;[^}]*border-radius:\s*var\(--radius-lg\);[^}]*background-color:\s*var\(--surface-muted\);/s);
    expect(tokensCss).toMatch(
      /@media\s*\(width\s*<\s*600px\)\s*\{[\s\S]*\.local-agent-row-main\s*\{[^}]*min-inline-size:\s*var\(--spacing-theme-tile-min\);/
    );

    const stageSrc = readFileSync(
      resolve(process.cwd(), "src/features/welcome/FirstAgentStage.tsx"),
      "utf8"
    );
    const aliasSrc = readFileSync(
      resolve(process.cwd(), "src/features/welcome/PersonalAgentAliasDialog.tsx"),
      "utf8"
    );
    expect(stageSrc).not.toContain("<svg");
    expect(aliasSrc).not.toContain("<svg");
    expect(stageSrc).not.toContain("invoke(");
    expect(aliasSrc).not.toContain("invoke(");
  });

  it("별칭 창을 취소 · Esc로 닫으면 원래 연결 단추로, 확인으로 연결을 마치면 연결된 줄로 초점이 이동한다", async () => {
    const savedAgents: PersonalAgentSummary[] = [];
    personalPort.list.mockImplementation(async () => ({
      state: "ok",
      agents: [...savedAgents],
    }));
    personalPort.enable.mockImplementation(async (harness, alias) => {
      const created: PersonalAgentSummary = {
        id: "agent-codex-1",
        handle: alias,
        displayName: alias,
        harness,
        enabled: true,
        label: "내 Codex",
      };
      savedAgents.push(created);
      return created;
    });
    const { unmount } = mountStage({ role: "owner" });
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-action-codex"]') !== null,
      "codex connect button ready"
    );

    // 1) 취소 단추로 닫기 -> 원래 「연결」 단추로 복귀
    const connectBtn = document.querySelector<HTMLButtonElement>('[data-testid="local-agent-action-codex"]');
    if (!connectBtn) throw new Error("missing codex connect button");
    act(() => {
      connectBtn.focus();
      connectBtn.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-alias-dialog"]') !== null,
      "alias open for cancel"
    );
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="local-agent-alias-cancel"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-alias-dialog"]') === null,
      "alias closed after cancel"
    );
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(
      document.querySelector('[data-testid="local-agent-action-codex"]')
    );

    // 2) Esc 키로 닫기 -> 원래 「연결」 단추로 복귀
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="local-agent-action-codex"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-alias-dialog"]') !== null,
      "alias open for escape"
    );
    act(() => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
      );
    });
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-alias-dialog"]') === null,
      "alias closed after escape"
    );
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(
      document.querySelector('[data-testid="local-agent-action-codex"]')
    );

    // 3) 확인으로 연결 마치기 -> 연결 단추가 사라져도 BODY로 떨어지지 않고 연결된 줄로 이동
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="local-agent-action-codex"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-alias-dialog"]') !== null,
      "alias open for confirm"
    );
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="local-agent-alias-confirm"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-alias-dialog"]') === null,
      "alias closed after confirm"
    );
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-action-codex"]') === null,
      "connect button removed"
    );
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(
      document.querySelector('[data-testid="local-agent-tool-codex"]')
    );
    unmount();
  });

  it("줄 끝 단추의 낭독 이름에 도구 이름이 붙어 한 장면에서 서로 겹치지 않는다(보이는 글자는 그대로)", async () => {
    // 1) 혼합 장면 (로그인 · 연결 · 공식 안내 · API 키 공식 안내)
    const mixed = mountStage({ role: "owner" });
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-state-tools"]') !== null,
      "mixed scene ready"
    );
    const mixedButtons = [
      ...document.querySelectorAll<HTMLButtonElement>(".local-agent-row-action button"),
    ];
    expect(mixedButtons).toHaveLength(4);
    expect(mixedButtons.map((btn) => btn.textContent?.trim())).toEqual([
      "로그인",
      "연결",
      "설치 안내",
      "설치 안내",
    ]);
    const mixedAria = mixedButtons.map((btn) => btn.getAttribute("aria-label") ?? "");
    expect(mixedAria).toEqual([
      "Claude Code 로그인",
      "Codex CLI 연결",
      "Grok Build 설치 안내",
      "Antigravity 설치 안내",
    ]);
    expect(new Set(mixedAria).size).toBe(mixedAria.length);
    mixed.unmount();

    // 2) 설치 0개 장면 (앞 두 줄 보이는 글자가 모두 「설치 안내」여도 낭독 이름은 서로 다르다)
    vi.mocked(detectLocalTools).mockResolvedValue(PROBES_EMPTY);
    const empty = mountStage({ role: "owner" });
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-state-empty"]') !== null,
      "empty scene ready"
    );
    const emptyButtons = [
      ...document.querySelectorAll<HTMLButtonElement>(".local-agent-row-action button"),
    ];
    expect(emptyButtons).toHaveLength(4);
    expect(emptyButtons[0]?.textContent?.trim()).toBe("설치 안내");
    expect(emptyButtons[1]?.textContent?.trim()).toBe("설치 안내");
    const emptyAria = emptyButtons.map((btn) => btn.getAttribute("aria-label") ?? "");
    expect(emptyAria).toEqual([
      "Claude Code 설치 안내",
      "Codex CLI 설치 안내",
      "Grok Build 설치 안내",
      "Antigravity 설치 안내",
    ]);
    expect(new Set(emptyAria).size).toBe(emptyAria.length);
    empty.unmount();
  });
});

describe("오프라인에서도 온보딩의 이 장은 그대로 진행된다 (#6725)", () => {
  it("오프라인 안내가 서고, 「지금은 건너뛰기」는 흐름의 건너뛰기 손을 부르며 표지를 남긴다", async () => {
    offlineSlot.current = true;
    vi.mocked(fetchRoster).mockImplementation(async () => [makeMember("owner")]);
    const onSkip = vi.fn();
    const stage = mountStage({ role: "owner", mode: "onboarding", onSkip });
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-offline"]') !== null,
      "offline note"
    );
    await waitFor(
      () => document.querySelector('[data-testid="first-agent-skip"]') !== null,
      "skip ready"
    );
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="first-agent-skip"]')?.click();
    });
    expect(onSkip).toHaveBeenCalledTimes(1);
    // 건너뛰기 손이 따로 오면 「계속」 손은 부르지 않는다.
    expect(stage.onContinue).not.toHaveBeenCalled();
    expect(readFirstAgentMarker(WS)).toBe("skipped");
    stage.unmount();
  });
});

describe("들어온 뒤 온보딩 틀 안의 장 (#6816)", () => {
  function fakeSlot(): { slot: OnboardingFlowSlot; actions: () => OnboardingStepActions | null; focusPrimary: ReturnType<typeof vi.fn> } {
    let current: OnboardingStepActions | null = null;
    const focusPrimary = vi.fn();
    return {
      slot: {
        setStepActions: (actions) => {
          current = actions;
        },
        focusPrimary,
        reportConnected: () => undefined,
      },
      actions: () => current,
      focusPrimary,
    };
  }

  it("틀 안에서는 자기 머리 줄 · 진행 점 · 건너뛰기 · 계속을 내려놓고, 틀이 부를 손을 맡긴다", async () => {
    vi.mocked(fetchRoster).mockImplementation(async () => [makeMember("owner")]);
    const fake = fakeSlot();
    const onSkip = vi.fn();
    const stage = mountStage({ role: "owner", mode: "onboarding", onSkip, flowSlot: fake.slot });
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-tool-list"]') !== null,
      "tools"
    );
    // 같은 단추가 두 벌 서지 않는다: 장 쪽의 머리 줄 · 점 · 단추는 0개.
    expect(document.querySelector('[data-testid="onboarding-step-chrome"]')).toBeNull();
    expect(document.querySelector('[data-testid="onboarding-dots"]')).toBeNull();
    expect(document.querySelector('[data-testid="onboarding-frame"]')).toBeNull();
    expect(document.querySelector('[data-testid="first-agent-skip"]')).toBeNull();
    expect(document.querySelector('[data-testid="first-agent-continue"]')).toBeNull();
    // 내용(제목 · 도구 목록)은 그대로 선다.
    expect(document.getElementById("first-agent-heading")).not.toBeNull();

    const actions = fake.actions();
    expect(actions).not.toBeNull();
    act(() => actions?.skip());
    expect(onSkip).toHaveBeenCalledTimes(1);
    expect(stage.onContinue).not.toHaveBeenCalled();
    expect(readFirstAgentMarker(WS)).toBe("skipped");
    stage.unmount();
    // 장이 내려가면 맡긴 손을 거둔다.
    expect(fake.actions()).toBeNull();
  });

  it("틀의 「계속」은 장의 계속 손(끝냄 표지 · 첫 대화 주소)을 지난다", async () => {
    vi.mocked(fetchRoster).mockImplementation(async () => [makeMember("owner")]);
    const fake = fakeSlot();
    const stage = mountStage({ role: "owner", mode: "onboarding", flowSlot: fake.slot });
    await waitFor(() => document.querySelector('[data-testid="agent-connect-pick-claude"]') !== null, "tiles");
    // 이을 것이 켜져 있으면 「계속」은 잇기다(#8091). 모두 끄면 장의 계속 손을 지난다.
    act(() => {
      for (const id of ["claude", "codex"]) {
        document.querySelector<HTMLInputElement>(`[data-testid="agent-connect-pick-${id}"]`)?.click();
      }
    });
    act(() => fake.actions()?.primary());
    expect(personalPort.enable).not.toHaveBeenCalled();
    expect(stage.onContinue).toHaveBeenCalledTimes(1);
    expect(readFirstAgentMarker(WS)).toBe("done");
    expect(takeFirstAgentResumeHash()).not.toBeNull();
    stage.unmount();
  });

  it("브라우저에서도 카드 안의 「계속」이 따로 서지 않는다(틀의 계속 하나)", async () => {
    envSlot.desktop = false;
    vi.mocked(fetchRoster).mockImplementation(async () => [makeMember("owner")]);
    const fake = fakeSlot();
    const stage = mountStage({ role: "owner", mode: "onboarding", flowSlot: fake.slot });
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-state-browser"]') !== null,
      "browser"
    );
    expect(document.querySelector('[data-testid="first-agent-continue"]')).toBeNull();
    stage.unmount();
  });

  it("양성 대조: 틀 밖(캡처 자세 · 단독)에서는 자기 머리 줄 · 건너뛰기 · 계속이 그대로 선다", async () => {
    vi.mocked(fetchRoster).mockImplementation(async () => [makeMember("owner")]);
    const stage = mountStage({ role: "owner", mode: "onboarding" });
    await waitFor(
      () => document.querySelector('[data-testid="first-agent-skip"]') !== null,
      "skip"
    );
    expect(document.querySelector('[data-testid="onboarding-step-chrome"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="first-agent-continue"]')).not.toBeNull();
    stage.unmount();
  });

  it("다시 열기(reentry)는 틀 자리가 있어도 자기 뒤로 단추를 지킨다", async () => {
    vi.mocked(fetchRoster).mockImplementation(async () => [makeMember("owner")]);
    const fake = fakeSlot();
    const stage = mountStage({ role: "owner", mode: "reentry", flowSlot: fake.slot });
    await waitFor(
      () => document.querySelector('[data-testid="ai-connect-reentry-back"]') !== null,
      "reentry back"
    );
    expect(fake.actions()).toBeNull();
    stage.unmount();
  });
});
