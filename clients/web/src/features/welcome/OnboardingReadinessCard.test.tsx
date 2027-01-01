// @vitest-environment jsdom

import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { HashRouter } from "react-router-dom";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { waitFor as rtlWaitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PersonalAgentSummary } from "@momo/core/features/ai/harnessCard";
import type { DeviceKey, SigningContext } from "@momo/core/features/auth/deviceKeys";
import {
  fetchHumanControlSignatureRequired,
  fetchSigningContext,
  listDeviceKeys,
  rebindDeviceKey,
  registerRootDeviceKey,
} from "@momo/core/features/auth/deviceKeys";
import {
  callReadiness,
  callReadinessStepProgress,
  type CallReadinessInput,
} from "@momo/core/features/auth/callReadiness";
import type { LocalToolProbe } from "@momo/core/features/hostedAgents/detect";
import {
  HOST_FOLDER_WAIT_MS,
  ONBOARDING_READINESS_KEYS,
} from "@momo/core/features/onboarding/localAgentStage";
import type { LocalWorkHostStatus, WorkHostAccount } from "@momo/core/features/settings/thisMacHost";
import { fetchWorkspace, fetchWorkToolProfiles } from "@momo/core/features/settings/api";
import type { RosterMember, WorkHost } from "@momo/core/lib/api";
import { fetchRoster, fetchWorkHosts, listChannels } from "@momo/core/lib/api";
import { bindCredential } from "@momo/core/lib/requestBinding";
import { nextSessionEpoch } from "@momo/core/lib/sessionStamp";
import { catalog as en } from "@momo/core/i18n/generated/en-US";
import { createLocaleService, resolveLocaleContext, type LocaleService } from "@momo/core/i18n";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { writeAiDefaults } from "@/features/settings/aiDefaultsStore";
import { THIS_MAC_QUERY_KEY } from "@/features/settings/deviceKeysShared";
import {
  desktopDeviceKey,
  desktopPty,
  desktopWorkHost,
  detectLocalTools,
  type DesktopDeviceKeyStatus,
} from "@/lib/tauri";
import { koreanLocale } from "@/testing/koLocale";
import { FirstAgentStage } from "./FirstAgentStage";
import { OnboardingFlow } from "./OnboardingFlow";
import { OnboardingReadinessCard } from "./OnboardingReadinessCard";
import { clearAllFirstAgentMarkers } from "./firstAgentStore";
import { clearOnboardingFlowStep, writeOnboardingFlowStep } from "./onboardingFlowStore";

// =============================================================================
// 온보딩 O4 「마」 걸음 카드(MA1~MA7 · MA9) 통합 · 보안 · 다국어 시험 (#7463).
// =============================================================================

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const OTHER = "00000000-0000-7000-8000-000000000202";
const HOST = "00000000-0000-7000-8000-00000000f001";
const KEY = "00000000-0000-7000-8000-00000000d001";
const GENERAL_ID = "00000000-0000-7000-8000-000000000301";
const ORIGIN = "https://team.example.test";
const PUBLIC_KEY = "Al5MJdwsIiT7groXgUDS9kC6VMwSS1QutnuZEZlbxi5S";

const koLocale = await koreanLocale();
const enAppLocale: AppLocale = await createAppLocale(
  {
    readPreference: () => "en-US",
    writePreference: () => undefined,
    readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }),
  },
  { loadCatalog: async () => en, applyLang: () => undefined }
);
const enService: LocaleService = createLocaleService(
  resolveLocaleContext("en-US", { languages: ["en-US"], timeZone: "UTC" })
);
enService.updateContext({
  ...enService.context,
  messageLocale: "en-US",
  catalog: en,
});
void enService;

const mockState = vi.hoisted(() => ({
  origin: "https://team.example.test",
  claim: {
    slot: 1,
    generation: "gen-1",
    origin: "https://team.example.test",
    workspaceId: "00000000-0000-7000-8000-000000000001",
    memberId: "00000000-0000-7000-8000-000000000101",
  } as WorkHostAccount | null,
  flowPort: {
    list: vi.fn(),
    enable: vi.fn(),
    disable: vi.fn(),
  },
}));

vi.mock("@/features/workbench/local/localTerminalRuntime", async () => ({
  HeadlessTerminal: (await import("@xterm/headless")).Terminal,
  SerializeAddon: class { activate() {} dispose() {} },
}));
vi.mock("@/features/workbench/local/LocalTerminalPane", () => ({ LocalTerminalPane: () => null }));

vi.mock("@/features/aiHub/tools/personalAgentPort", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/aiHub/tools/personalAgentPort")>();
  return {
    ...actual,
    createPersonalAgentPort: () => mockState.flowPort,
  };
});

vi.mock("@momo/core/features/auth/deviceKeys", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/auth/deviceKeys")>();
  return {
    ...actual,
    fetchHumanControlSignatureRequired: vi.fn(async () => true),
    listDeviceKeys: vi.fn(async () => []),
    registerRootDeviceKey: vi.fn(),
    rebindDeviceKey: vi.fn(),
    fetchSigningContext: vi.fn(async () => ({ sessionId: "sess-1" })),
  };
});

vi.mock("@momo/core/features/settings/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/settings/api")>();
  return {
    ...actual,
    resolveServerBaseUrl: () => mockState.origin,
    fetchWorkToolProfiles: vi.fn(async () => [
      { toolKey: "claude", enabled: true },
      { toolKey: "codex", enabled: true },
    ]),
    fetchWorkspace: vi.fn(async () => ({
      id: WS,
      slug: "test",
      name: "테스트",
      updatedAtMs: 0,
      roleLabels: {},
      welcomeAgentMemberId: null,
      welcomePrompt: "",
      subscriptionAgentsEnabled: true,
    })),
  };
});

vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return {
    ...actual,
    fetchRoster: vi.fn(async () => [makeHuman()]),
    listChannels: vi.fn(async () => [
      { id: GENERAL_ID, workspaceId: WS, name: "general", kind: "public", muted: false },
    ]),
    fetchWorkHosts: vi.fn(async () => []),
  };
});

vi.mock("@momo/core/lib/requestBinding", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/requestBinding")>();
  return {
    ...actual,
    bindCredential: vi.fn(() => ({
      token: "tok-own",
      base: ORIGIN,
      pin: { origin: ORIGIN, pageOrigin: ORIGIN },
    })),
  };
});

vi.mock("@/lib/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/session")>();
  return {
    ...actual,
    currentAccountClaim: () => mockState.claim,
    getAccountLedger: () => ({
      version: 1,
      rows: [
        {
          slot: 2,
          generation: "gen-other",
          origin: "https://secret-other.example.test",
          workspaceId: "00000000-0000-7000-8000-000000000999",
          workspaceName: "SecretOtherWorkspace",
          memberId: OTHER,
          displayName: "SecretOtherUser",
          email: "secret-other@example.test",
        },
      ],
    }),
    accountClaimOf: (slot: number) =>
      slot === 2
        ? {
            slot: 2,
            generation: "gen-other",
            origin: "https://secret-other.example.test",
            workspaceId: "00000000-0000-7000-8000-000000000999",
            memberId: OTHER,
          }
        : null,
  };
});

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  const detectLocalTools = vi.fn();
  return {
    ...actual,
    isDesktop: () => true,
    detectLocalTools,
    // 같은 셸 명령 하나다: 로그인을 묻는 두 도구만 추린다.
    detectLocalHarnesses: vi.fn(async () =>
      ((await detectLocalTools()) as LocalToolProbe[]).filter((probe) => probe.id === "claude" || probe.id === "codex")
    ),
    openExternalUrl: vi.fn(async () => true),
    desktopPty: {
      spawn: vi.fn(async () => {
        throw new Error("must never spawn");
      }),
      write: vi.fn(),
      resize: vi.fn(),
      kill: vi.fn(),
      ack: vi.fn(),
    },
    desktopDeviceKey: {
      status: vi.fn(),
      create: vi.fn(),
      bindRoot: vi.fn(),
      signRebind: vi.fn(),
      signControl: vi.fn(),
      signEndorse: vi.fn(),
      signRevoke: vi.fn(),
      deliverRevocation: vi.fn(),
      resetSignatureRequirement: vi.fn(),
    },
    desktopWorkHost: {
      status: vi.fn(),
      register: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
      forget: vi.fn(),
      share: vi.fn(),
    },
  };
});

function makeHuman(): RosterMember {
  return {
    id: ME,
    workspaceId: WS,
    kind: "human",
    status: "active",
    displayName: "사용자",
    handle: "owner1",
    role: "owner",
    channelCount: 1,
    channelIds: [GENERAL_ID],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  };
}

function makeDeviceLocal(over: Partial<DesktopDeviceKeyStatus> = {}): DesktopDeviceKeyStatus {
  return {
    support: "ready",
    publicKey: PUBLIC_KEY,
    fingerprint: "AB:CD",
    root: { keyId: KEY },
    host: null,
    ...over,
  } as DesktopDeviceKeyStatus;
}

function makeRootKey(over: Partial<DeviceKey> = {}): DeviceKey {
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

function makeLocalHost(over: Partial<LocalWorkHostStatus> = {}): LocalWorkHostStatus {
  return {
    sidecar: true,
    registered: { hostId: HOST, workspaceId: WS, ownerMemberId: ME, serverUrl: ORIGIN },
    running: true,
    heartbeat: { lastOkAtMs: 1, failing: false },
    adapters: [
      { key: "claude", executable: "claude-agent-acp", found: true },
      { key: "codex", executable: "codex-acp", found: true },
    ],
    allowedTools: ["claude", "codex"],
    workFolder: "oort-work",
    displayNameSuggestion: "MyMac",
    ...over,
  };
}

function makeWorkHost(over: Partial<WorkHost> = {}): WorkHost {
  return {
    id: HOST,
    workspaceId: WS,
    scope: "member",
    ownerMemberId: ME,
    type: "app",
    displayName: "MyMac",
    capabilities: {},
    createdAtMs: 0,
    online: true,
    defaultFolderId: "fld_0123456789abcdef0123",
    ...over,
  } as WorkHost;
}

function makeReadinessInput(over: Partial<CallReadinessInput> = {}): CallReadinessInput {
  return {
    client: "desktop",
    signatureRequired: true,
    signingDevice: { kind: "value", value: { local: makeDeviceLocal(), keys: [makeRootKey()] } },
    localHost: {
      kind: "value",
      value: { status: makeLocalHost(), ownership: { kind: "mine" }, allowedTools: ["claude", "codex"] },
    },
    hosts: [makeWorkHost()],
    selfId: ME,
    workspaceId: WS,
    serverOrigin: ORIGIN,
    harness: "claude_code",
    toolProfileEnabled: true,
    ...over,
  };
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function makeSession(): SessionContextValue {
  return {
    session: {
      accessToken: "access",
      refreshToken: "refresh",
      member: {
        id: ME,
        workspaceId: WS,
        kind: "human",
        displayName: "사용자",
        handle: "owner1",
      },
    },
    workspaceId: WS,
    connStatus: "connected",
    signOut: vi.fn(),
  } as unknown as SessionContextValue;
}

const reactActEnv = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root | null = null;
let container: HTMLDivElement | null = null;

function renderNode(
  element: ReactElement,
  locale: AppLocale = koLocale,
  existingClient?: QueryClient
): { queryClient: QueryClient; rerender: (next: ReactElement) => void; unmount: () => void } {
  const queryClient =
    existingClient ??
    new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const wrap = (node: ReactElement) => (
    <LocaleProvider locale={locale}>
      <QueryClientProvider client={queryClient}>
        <HashRouter>
          <SessionProvider value={makeSession()}>{node}</SessionProvider>
        </HashRouter>
      </QueryClientProvider>
    </LocaleProvider>
  );
  act(() => {
    root?.render(wrap(element));
  });
  return {
    queryClient,
    rerender: (next: ReactElement) => {
      act(() => {
        root?.render(wrap(next));
      });
    },
    unmount: () => {
      act(() => {
        root?.unmount();
      });
      container?.remove();
      root = null;
      container = null;
    },
  };
}

/** 틀 안의 연결 장(#8091)은 찾은 도구를 켠 채로 선다. 이 파일이 재는 것은 Claude Code 한 도구라 Codex를 끈다. */
async function pickOnlyClaude(): Promise<void> {
  const codex = () => document.querySelector<HTMLInputElement>('[data-testid="agent-connect-pick-codex"]');
  await waitFor(() => codex() !== null, "codex tile");
  act(() => codex()?.click());
  await waitFor(() => codex()?.checked === false, "codex turned off");
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  await rtlWaitFor(
    () => {
      if (!predicate()) throw new Error(`waiting for ${label}`);
    },
    { timeout: 3000 }
  );
}

beforeAll(() => {
  reactActEnv.IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  clearAllFirstAgentMarkers();
  clearOnboardingFlowStep();
  mockState.origin = ORIGIN;
  mockState.claim = { slot: 1, generation: "gen-1", origin: ORIGIN, workspaceId: WS, memberId: ME };
  mockState.flowPort.list.mockResolvedValue({ state: "ok", agents: [] });
  mockState.flowPort.enable.mockReset();
  mockState.flowPort.disable.mockReset();
  vi.mocked(fetchHumanControlSignatureRequired).mockResolvedValue(true);
  vi.mocked(fetchWorkToolProfiles).mockResolvedValue([
    { toolKey: "claude", enabled: true },
    { toolKey: "codex", enabled: true },
  ]);
  vi.mocked(listDeviceKeys).mockResolvedValue([]);
  vi.mocked(fetchWorkHosts).mockReset();
  vi.mocked(fetchWorkHosts).mockResolvedValue([]);
  vi.mocked(fetchRoster).mockResolvedValue([makeHuman()]);
  vi.mocked(listChannels).mockResolvedValue([
    { id: GENERAL_ID, workspaceId: WS, name: "general", kind: "public", muted: false },
  ]);
  vi.mocked(fetchWorkspace).mockResolvedValue({
    id: WS,
    slug: "test",
    name: "테스트",
    updatedAtMs: 0,
    roleLabels: {},
    welcomeAgentMemberId: null,
    welcomePrompt: "",
    subscriptionAgentsEnabled: true,
  } as never);
  vi.mocked(bindCredential).mockReturnValue({
    token: "tok-own",
    base: ORIGIN,
    pin: { origin: ORIGIN, pageOrigin: ORIGIN },
  });
  vi.mocked(desktopDeviceKey.status).mockResolvedValue(makeDeviceLocal({ root: null }));
  vi.mocked(desktopWorkHost.status).mockReset();
  vi.mocked(desktopWorkHost.status).mockResolvedValue(
    makeLocalHost({ registered: null, running: false, heartbeat: null, allowedTools: null })
  );
  vi.mocked(detectLocalTools).mockReset();
  vi.mocked(detectLocalTools).mockResolvedValue([
    { id: "claude", installed: true, auth: "logged_in" },
    { id: "codex", installed: true, auth: "logged_in" },
    { id: "grok", installed: false, auth: "unknown" },
    { id: "antigravity", installed: false, auth: "unknown" },
  ] satisfies LocalToolProbe[]);
});

afterEach(() => {
  vi.useRealTimers();
  if (root) {
    act(() => {
      root?.unmount();
    });
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
});

describe("MA2 · 서명 기기 등록 (비밀번호 저장 0 · 자동 실행 0 · 두 번 눌러도 요청 1회)", () => {
  it("자동 실행 0회, 비밀번호 재확인 → 시스템 확인 · Touch ID 순으로 등록, 두 번 눌러도 1회, 비밀번호 저장 0건", async () => {
    const callOrder: string[] = [];
    let resolveRegister!: (row: DeviceKey) => void;
    vi.mocked(registerRootDeviceKey).mockImplementation(
      () =>
        new Promise<DeviceKey>((resolve) => {
          callOrder.push("registerRootDeviceKey");
          resolveRegister = resolve;
        })
    );
    vi.mocked(desktopDeviceKey.bindRoot).mockImplementation(async () => {
      callOrder.push("bindRoot");
      return { status: makeDeviceLocal(), host: { kind: "pinned" } } as never;
    });

    const input = makeReadinessInput({
      signingDevice: { kind: "value", value: { local: makeDeviceLocal({ root: null }), keys: [] } },
      hosts: [],
      localHost: {
        kind: "value",
        value: {
          status: makeLocalHost({ registered: null, running: false, heartbeat: null, allowedTools: null }),
          ownership: { kind: "none" },
        },
      },
    });
    const readiness = callReadiness(input);
    const progress = callReadinessStepProgress(readiness);

    renderNode(
      <OnboardingReadinessCard
        harness="claude"
        handle="owner1-claude"
        workspaceId={WS}
        memberId={ME}
        offline={false}
        readiness={readiness}
        progress={progress}
        signingState="unregistered"
        deviceLocal={makeDeviceLocal({ root: null })}
        deviceKeys={[]}
        localHost={makeLocalHost({ registered: null, running: false, heartbeat: null, allowedTools: null })}
        folderWaitStartedAt={null}
        onHostRegistered={vi.fn()}
        onSettleHost={vi.fn(async () => undefined)}
        onRecheck={vi.fn(async () => undefined)}
        onLater={vi.fn()}
      />
    );

    // MA1: 1 / 4 표시, 지금 걸음 MA2, 다음 걸음 목록.
    expect(document.querySelector('[data-testid="readiness-step-counter"]')?.textContent).toBe("1 / 4");
    expect(document.querySelector('[data-testid="readiness-current-step"]')?.getAttribute("data-step")).toBe(
      "not_signing_device"
    );
    expect(document.querySelectorAll('[data-testid="readiness-upcoming-list"] li')).toHaveLength(3);

    // 자동 실행 0회.
    expect(registerRootDeviceKey).toHaveBeenCalledTimes(0);
    expect(desktopDeviceKey.create).toHaveBeenCalledTimes(0);
    expect(desktopDeviceKey.bindRoot).toHaveBeenCalledTimes(0);

    // 비밀번호 입력 후 두 번 연속 제출해도 요청 1회.
    const pwInput = document.querySelector<HTMLInputElement>('[data-testid="readiness-signing-password"]')!;
    const submitBtn = document.querySelector<HTMLButtonElement>('[data-testid="readiness-signing-submit"]')!;
    const secretPw = "SuperSecret-Pass-9876";
    act(() => {
      setInputValue(pwInput, secretPw);
    });
    act(() => {
      submitBtn.click();
      submitBtn.click();
    });

    await waitFor(() => callOrder.includes("registerRootDeviceKey"), "register called");
    expect(registerRootDeviceKey).toHaveBeenCalledTimes(1);
    expect(registerRootDeviceKey).toHaveBeenCalledWith(WS, {
      publicKey: PUBLIC_KEY,
      label: "Mac",
      currentPassword: secretPw,
    });

    act(() => {
      resolveRegister(makeRootKey());
    });
    await waitFor(() => callOrder.includes("bindRoot"), "bindRoot called");
    expect(callOrder).toEqual(["registerRootDeviceKey", "bindRoot"]);
    expect(desktopDeviceKey.bindRoot).toHaveBeenCalledTimes(1);

    // 비밀번호 저장 0건 (storage + DOM + input 값 비움).
    expect(pwInput.value).toBe("");
    expect(JSON.stringify(localStorage)).not.toContain(secretPw);
    expect(JSON.stringify(sessionStorage)).not.toContain(secretPw);
    expect(document.body.textContent ?? "").not.toContain(secretPw);
  });
});

describe("MA3 · 실행 자리 등록 (세 줄 먼저 보임 · 기존 등록 길 · 서버 다른 토큰 전송 0회)", () => {
  it("세 줄을 먼저 보이고, 서버가 다른 토큰이면 전송 0회(음성), 같은 서버면 1회(양성)", async () => {
    const input = makeReadinessInput({
      hosts: [],
      localHost: {
        kind: "value",
        value: {
          status: makeLocalHost({ registered: null, running: false, heartbeat: null, allowedTools: null }),
          ownership: { kind: "none" },
        },
      },
    });
    const readiness = callReadiness(input);
    const progress = callReadinessStepProgress(readiness);
    const onHostRegistered = vi.fn();
    const onSettleHost = vi.fn(async () => undefined);

    // 음성 대조: 토큰의 pin이 다른 서버.
    vi.mocked(bindCredential).mockReturnValue({
      token: "tok-other-server",
      base: "https://other-server.example.test",
      pin: { origin: "https://other-server.example.test", pageOrigin: ORIGIN },
    });

    renderNode(
      <OnboardingReadinessCard
        harness="claude"
        handle="owner1-claude"
        workspaceId={WS}
        memberId={ME}
        offline={false}
        readiness={readiness}
        progress={progress}
        signingState="bound"
        deviceLocal={makeDeviceLocal()}
        deviceKeys={[makeRootKey()]}
        localHost={makeLocalHost({ registered: null, running: false, heartbeat: null, allowedTools: null })}
        folderWaitStartedAt={null}
        onHostRegistered={onHostRegistered}
        onSettleHost={onSettleHost}
        onRecheck={vi.fn(async () => undefined)}
        onLater={vi.fn()}
      />
    );

    // 세 줄이 누르기 전에 먼저 보임.
    const notices = [...document.querySelectorAll('[data-testid="readiness-host-notices"] li')].map(
      (el) => el.textContent
    );
    expect(notices).toEqual([
      koLocale.service.formatMessage(ONBOARDING_READINESS_KEYS.hostNoticeRunHere),
      koLocale.service.formatMessage(ONBOARDING_READINESS_KEYS.hostNoticeWorkFolder),
      koLocale.service.formatMessage(ONBOARDING_READINESS_KEYS.hostNoticeAllDevices),
    ]);

    // 자동 실행 0회.
    expect(desktopWorkHost.register).toHaveBeenCalledTimes(0);

    // 음성 대조 클릭: 다른 서버 토큰이므로 register 호출 0회.
    const btn = document.querySelector<HTMLButtonElement>('[data-testid="readiness-host-register"]')!;
    act(() => {
      btn.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="readiness-host-error"]') !== null,
      "wrong server error shown"
    );
    expect(desktopWorkHost.register).toHaveBeenCalledTimes(0);

    // 양성 대조: 같은 서버 토큰으로 전환 후 두 번 눌러도 1회.
    vi.mocked(bindCredential).mockReturnValue({
    token: "tok-own",
    base: ORIGIN,
    pin: { origin: ORIGIN, pageOrigin: ORIGIN },
  });
    let resolveReg!: (status: LocalWorkHostStatus) => void;
    vi.mocked(desktopWorkHost.register).mockImplementation(
      () =>
        new Promise<LocalWorkHostStatus>((resolve) => {
          resolveReg = resolve;
        })
    );
    act(() => {
      btn.click();
      btn.click();
    });
    expect(desktopWorkHost.register).toHaveBeenCalledTimes(1);
    act(() => {
      resolveReg(makeLocalHost());
    });
    await waitFor(() => onHostRegistered.mock.calls.length === 1, "onHostRegistered called");
    expect(onSettleHost).toHaveBeenCalledTimes(1);
  });
});

describe("MA4 · 질문용 폴더 대기 시간 상수 직전/직후 구분", () => {
  it("HOST_FOLDER_WAIT_MS 직전에는 준비 중, 직후에는 다시 확인으로 구분한다", () => {
    vi.useFakeTimers();
    const start = 1_700_000_000_000;
    vi.setSystemTime(start);

    const input = makeReadinessInput({
      hosts: [makeWorkHost({ defaultFolderId: undefined })],
    });
    const readiness = callReadiness(input);
    const progress = callReadinessStepProgress(readiness);

    renderNode(
      <OnboardingReadinessCard
        harness="claude"
        handle="owner1-claude"
        workspaceId={WS}
        memberId={ME}
        offline={false}
        readiness={readiness}
        progress={progress}
        signingState="bound"
        deviceLocal={makeDeviceLocal()}
        deviceKeys={[makeRootKey()]}
        localHost={makeLocalHost()}
        folderWaitStartedAt={start}
        onHostRegistered={vi.fn()}
        onSettleHost={vi.fn(async () => undefined)}
        onRecheck={vi.fn(async () => undefined)}
        onLater={vi.fn()}
      />
    );

    // 시간 상수 직전 (HOST_FOLDER_WAIT_MS - 1): 준비 중.
    act(() => {
      vi.advanceTimersByTime(HOST_FOLDER_WAIT_MS - 1);
    });
    expect(document.querySelector('[data-testid="readiness-step-ma4"]')?.getAttribute("data-wait-state")).toBe(
      "waiting"
    );
    expect(document.querySelector('[data-testid="readiness-recheck"]')).toBeNull();

    // 시간 상수 직후 (+1ms): 다시 확인.
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(document.querySelector('[data-testid="readiness-step-ma4"]')?.getAttribute("data-wait-state")).toBe(
      "timed-out"
    );
    expect(document.querySelector('[data-testid="readiness-recheck"]')).not.toBeNull();
  });
});

describe("MA5 · ACP 어댑터 명령 복사(대신 설치 0회) · Codex 로그인은 실행 자리 보고만", () => {
  it("ACP 어댑터가 없으면 실측 명령만 복사하고 다시 확인하며 대신 설치 호출은 0회다", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const input = makeReadinessInput({
      hosts: [],
      localHost: {
        kind: "value",
        value: {
          status: makeLocalHost({
            registered: null,
            running: false,
            heartbeat: null,
            adapters: [{ key: "claude", executable: "claude-agent-acp", found: false }],
            allowedTools: null,
          }),
          ownership: { kind: "none" },
        },
      },
    });
    const readiness = callReadiness(input);
    const progress = callReadinessStepProgress(readiness);
    const onRecheck = vi.fn(async () => undefined);

    renderNode(
      <OnboardingReadinessCard
        harness="claude"
        handle="owner1-claude"
        workspaceId={WS}
        memberId={ME}
        offline={false}
        readiness={readiness}
        progress={progress}
        signingState="bound"
        deviceLocal={makeDeviceLocal()}
        deviceKeys={[makeRootKey()]}
        localHost={makeLocalHost({
          registered: null,
          adapters: [{ key: "claude", executable: "claude-agent-acp", found: false }],
        })}
        folderWaitStartedAt={null}
        onHostRegistered={vi.fn()}
        onSettleHost={vi.fn(async () => undefined)}
        onRecheck={onRecheck}
        onLater={vi.fn()}
      />
    );

    expect(document.querySelector('[data-testid="readiness-adapter-command"]')?.textContent).toBe(
      "npm install -g @agentclientprotocol/claude-agent-acp"
    );
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="readiness-copy-command"]')?.click();
    });
    expect(writeText).toHaveBeenCalledWith("npm install -g @agentclientprotocol/claude-agent-acp");
    expect(desktopPty.spawn).toHaveBeenCalledTimes(0);

    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="readiness-recheck"]')?.click();
    });
    expect(onRecheck).toHaveBeenCalledTimes(1);
    expect(desktopPty.spawn).toHaveBeenCalledTimes(0);
  });

  it("Codex ACP 어댑터가 없으면 Codex 실측 명령을 독립적으로 표시·복사한다", () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const input = makeReadinessInput({
      harness: "codex",
      hosts: [],
      localHost: {
        kind: "value",
        value: {
          status: makeLocalHost({
            registered: null,
            running: false,
            heartbeat: null,
            adapters: [{ key: "codex", executable: "codex-acp", found: false }],
            allowedTools: null,
          }),
          ownership: { kind: "none" },
        },
      },
    });
    const readiness = callReadiness(input);
    const progress = callReadinessStepProgress(readiness);

    renderNode(
      <OnboardingReadinessCard
        harness="codex"
        handle="owner1-codex"
        workspaceId={WS}
        memberId={ME}
        offline={false}
        readiness={readiness}
        progress={progress}
        signingState="bound"
        deviceLocal={makeDeviceLocal()}
        deviceKeys={[makeRootKey()]}
        localHost={makeLocalHost({
          registered: null,
          adapters: [{ key: "codex", executable: "codex-acp", found: false }],
        })}
        folderWaitStartedAt={null}
        onHostRegistered={vi.fn()}
        onSettleHost={vi.fn(async () => undefined)}
        onRecheck={vi.fn(async () => undefined)}
        onLater={vi.fn()}
      />
    );
    expect(document.querySelector('[data-testid="readiness-adapter-command"]')?.textContent).toBe(
      "npm install -g @agentclientprotocol/codex-acp"
    );
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="readiness-copy-command"]')?.click();
    });
    expect(writeText).toHaveBeenCalledWith("npm install -g @agentclientprotocol/codex-acp");
    expect(desktopPty.spawn).toHaveBeenCalledTimes(0);
  });

  it("Codex는 실행 자리 보고가 없으면 ready가 아니며 tool_login 걸음을 보인다", () => {
    const input = makeReadinessInput({
      harness: "codex",
      hostToolLogin: null,
    });
    const readiness = callReadiness(input);
    const progress = callReadinessStepProgress(readiness);
    expect(progress.ready).toBe(false);
    expect(progress.currentStep).toBe("tool_login");

    renderNode(
      <OnboardingReadinessCard
        harness="codex"
        handle="owner1-codex"
        workspaceId={WS}
        memberId={ME}
        offline={false}
        readiness={readiness}
        progress={progress}
        signingState="bound"
        deviceLocal={makeDeviceLocal()}
        deviceKeys={[makeRootKey()]}
        localHost={makeLocalHost()}
        folderWaitStartedAt={null}
        onHostRegistered={vi.fn()}
        onSettleHost={vi.fn(async () => undefined)}
        onRecheck={vi.fn(async () => undefined)}
        onLater={vi.fn()}
      />
    );
    expect(document.querySelector('[data-testid="readiness-step-ma5-login"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="readiness-done-card"]')).toBeNull();
  });
});

describe("MA6 · 다른 계정이 쓰는 맥(등록 단추 0 · 계정 정보 0글자) · 서명 미수용 서버 연결 전 안내", () => {
  it("다른 계정이 등록한 맥은 등록 단추 0개이고 그 계정·워크스페이스·서버 정보가 0글자다", () => {
    const input = makeReadinessInput({
      hosts: [],
      localHost: {
        kind: "value",
        value: {
          status: makeLocalHost({
            registered: {
              hostId: HOST,
              workspaceId: "00000000-0000-7000-8000-000000000999",
              ownerMemberId: OTHER,
              serverUrl: "https://secret-other.example.test",
              accountSlot: 2,
              accountGeneration: "gen-other",
            },
            allowedTools: null,
          }),
          ownership: { kind: "other", slot: 2 },
        },
      },
    });
    const readiness = callReadiness(input);
    const progress = callReadinessStepProgress(readiness);

    renderNode(
      <OnboardingReadinessCard
        harness="claude"
        handle="owner1-claude"
        workspaceId={WS}
        memberId={ME}
        offline={false}
        readiness={readiness}
        progress={progress}
        signingState="bound"
        deviceLocal={makeDeviceLocal()}
        deviceKeys={[makeRootKey()]}
        localHost={makeLocalHost()}
        folderWaitStartedAt={null}
        onHostRegistered={vi.fn()}
        onSettleHost={vi.fn(async () => undefined)}
        onRecheck={vi.fn(async () => undefined)}
        onLater={vi.fn()}
      />
    );

    expect(document.querySelector('[data-testid="readiness-step-ma6-other"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="readiness-host-register"]')).toBeNull();
    const fullText = document.body.textContent ?? "";
    const ariaTexts = [...document.querySelectorAll("[aria-label]")].map((el) =>
      el.getAttribute("aria-label")
    );
    const combined = `${fullText} ${ariaTexts.join(" ")}`;
    for (const secret of [
      "SecretOtherWorkspace",
      "SecretOtherUser",
      "secret-other@example.test",
      "secret-other.example.test",
      OTHER,
      "00000000-0000-7000-8000-000000000999",
    ]) {
      expect(combined, `leaked ${secret}`).not.toContain(secret);
    }
  });

  it("서명 요청을 받지 않는 서버는 연결 전에 미리 안내한다", async () => {
    vi.mocked(fetchHumanControlSignatureRequired).mockResolvedValue(false);
    const port = {
      list: vi.fn(async () => ({ state: "ok" as const, agents: [] })),
      enable: vi.fn(),
      disable: vi.fn(),
    };
    renderNode(<FirstAgentStage onContinue={vi.fn()} port={port} />);
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-server-not-accepting"]') !== null,
      "server-not-accepting banner shown before connect"
    );
  });
});

describe("MA7 나중에 → 이어서 하기 · MA9 완료 → 로그인 만료 · 영어 화면 한글 0", () => {
  it("MA7 나중에 → 이어서 하기와 MA9 완료 → 로그인 만료 재판정을 재현한다", async () => {
    const saved: PersonalAgentSummary[] = [];
    const port = {
      list: vi.fn(async () => ({ state: "ok" as const, agents: [...saved] })),
      enable: vi.fn(async (harness: "claude_code" | "codex", alias: string) => {
        const created: PersonalAgentSummary = {
          id: "agent-claude-1",
          handle: alias,
          displayName: alias,
          harness,
          enabled: true,
          label: "개인",
        };
        saved.push(created);
        return created;
      }),
      disable: vi.fn(),
    };

    // 처음에는 서명 기기 미등록 + 호스트 미등록 상태.
    vi.mocked(desktopDeviceKey.status).mockResolvedValue(makeDeviceLocal({ root: null }));
    vi.mocked(listDeviceKeys).mockResolvedValue([]);
    vi.mocked(desktopWorkHost.status).mockResolvedValue(
      makeLocalHost({ registered: null, running: false, heartbeat: null, allowedTools: null })
    );
    vi.mocked(fetchWorkHosts).mockResolvedValue([]);

    renderNode(<FirstAgentStage onContinue={vi.fn()} port={port} />);
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-action-claude"]')?.getAttribute("data-action") === "connect",
      "claude connect ready"
    );

    // 별칭 등록 → 걸음 카드 열림.
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="local-agent-action-claude"]')?.click();
    });
    await waitFor(() => document.querySelector('[data-testid="local-agent-alias-confirm"]') !== null, "alias dialog");
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="local-agent-alias-confirm"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="onboarding-readiness-card"]') !== null,
      "readiness card opened"
    );

    // 주 단추(bg-primary)는 걸음 카드 안의 등록 단추 1개뿐!
    const stage = document.querySelector('[data-testid="first-agent-stage"]')!;
    const primaryDuringStep = [...stage.querySelectorAll("button")].filter((btn) =>
      btn.className.includes("bg-primary")
    );
    expect(primaryDuringStep).toHaveLength(1);
    expect(primaryDuringStep[0]?.getAttribute("data-testid")).toBe("readiness-signing-submit");

    // MA7: 「나중에」 클릭 → 카드 접히고 행에 「이어서 하기」 표시.
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="readiness-later"]')?.click();
    });
    await waitFor(() => document.querySelector('[data-testid="onboarding-readiness-card"]') === null, "card collapsed");
    expect(document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state")).toBe(
      "steps_remaining"
    );
    expect(document.querySelector('[data-testid="local-agent-action-claude"]')?.getAttribute("data-action")).toBe(
      "resume"
    );

    // 「이어서 하기」 클릭 → 카드 다시 열림.
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="local-agent-action-claude"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="onboarding-readiness-card"]') !== null,
      "card reopened"
    );

    // MA9: 모든 걸음 완료 상태가 되면 「연결됨」 + 주 단추가 「계속」으로 옮김.
    vi.mocked(desktopDeviceKey.status).mockResolvedValue(makeDeviceLocal());
    vi.mocked(listDeviceKeys).mockResolvedValue([makeRootKey()]);
    vi.mocked(desktopWorkHost.status).mockResolvedValue(makeLocalHost());
    vi.mocked(fetchWorkHosts).mockResolvedValue([makeWorkHost()]);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(
      () => document.querySelector('[data-testid="readiness-done-card"]') !== null,
      "MA9 ready done card"
    );
    expect(document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state")).toBe(
      "connected"
    );
    const primaryWhenReady = [...stage.querySelectorAll("button")].filter((btn) =>
      btn.className.includes("bg-primary")
    );
    expect(primaryWhenReady).toHaveLength(1);
    expect(primaryWhenReady[0]?.getAttribute("data-testid")).toBe("first-agent-continue");

    // MA9 로그인 만료: lineageLive: false가 된 뒤 focus로 재판정 → 「연결됨」이 내려감!
    vi.mocked(listDeviceKeys).mockResolvedValue([makeRootKey({ lineageLive: false })]);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(
      () =>
        document.querySelector('[data-testid="readiness-current-step"]')?.getAttribute("data-step") ===
        "not_signing_device",
      "MA9 login expiry drops connected state"
    );
    expect(document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state")).toBe(
      "steps_remaining"
    );
  });

  it("영어 화면(en-US)에서는 MA1~MA7 · MA9 모든 상태에 새 한글 문구가 0개다", () => {
    const scenarios: Array<[string, Partial<CallReadinessInput>]> = [
      ["MA2", { signingDevice: { kind: "value", value: { local: makeDeviceLocal({ root: null }), keys: [] } } }],
      [
        "MA3",
        {
          hosts: [],
          localHost: {
            kind: "value",
            value: {
              status: makeLocalHost({ registered: null, running: false, heartbeat: null, allowedTools: null }),
              ownership: { kind: "none" },
            },
          },
        },
      ],
      ["MA4", { hosts: [makeWorkHost({ defaultFolderId: undefined })] }],
      [
        "MA5-adapter",
        {
          hosts: [],
          localHost: {
            kind: "value",
            value: {
              status: makeLocalHost({
                registered: null,
                adapters: [{ key: "claude", executable: "claude-agent-acp", found: false }],
                allowedTools: null,
              }),
              ownership: { kind: "none" },
            },
          },
        },
      ],
      ["MA5-codex-login", { harness: "codex", hostToolLogin: null }],
      [
        "MA6-other",
        {
          hosts: [],
          localHost: {
            kind: "value",
            value: {
              status: makeLocalHost({ registered: null, allowedTools: null }),
              ownership: { kind: "other", slot: 2 },
            },
          },
        },
      ],
      ["MA6-server", { signatureRequired: false }],
      ["MA9-ready", {}],
    ];

    for (const [name, over] of scenarios) {
      const readiness = callReadiness(makeReadinessInput(over));
      const progress = callReadinessStepProgress(readiness);
      const rendered = renderNode(
        <OnboardingReadinessCard
          harness={over.harness === "codex" ? "codex" : "claude"}
          handle="owner1-claude"
          workspaceId={WS}
          memberId={ME}
          offline={false}
          readiness={readiness}
          progress={progress}
          signingState="unregistered"
          deviceLocal={makeDeviceLocal({ root: null })}
          deviceKeys={[]}
          localHost={makeLocalHost()}
          folderWaitStartedAt={Date.now()}
          onHostRegistered={vi.fn()}
          onSettleHost={vi.fn(async () => undefined)}
          onRecheck={vi.fn(async () => undefined)}
          onLater={vi.fn()}
        />,
        enAppLocale
      );
      const text = document.body.textContent ?? "";
      expect(text, `Korean leaked in en-US (${name}): ${text}`).not.toMatch(/[가-힣]/);
      rendered.unmount();
    }
  });
});

describe("r1 보안·승격 검수 수리 회귀 시험 (High 1~4 · Medium 1~3)", () => {
  it("High 1 · MA2 대기 중 계정이 전환되면 후속 등록 요청 0회, 실패·취소 때도 비밀번호를 비운다", async () => {
    let resolveKeys!: (rows: DeviceKey[]) => void;
    vi.mocked(listDeviceKeys).mockImplementationOnce(
      () =>
        new Promise<DeviceKey[]>((resolve) => {
          resolveKeys = resolve;
        })
    );

    const input = makeReadinessInput({
      signingDevice: { kind: "value", value: { local: makeDeviceLocal({ root: null }), keys: [] } },
      hosts: [],
      localHost: {
        kind: "value",
        value: {
          status: makeLocalHost({ registered: null, running: false, heartbeat: null, allowedTools: null }),
          ownership: { kind: "none" },
        },
      },
    });
    const readiness = callReadiness(input);
    const progress = callReadinessStepProgress(readiness);
    const onLater = vi.fn();

    renderNode(
      <OnboardingReadinessCard
        harness="claude"
        handle="owner1-claude"
        workspaceId={WS}
        memberId={ME}
        offline={false}
        readiness={readiness}
        progress={progress}
        signingState="unregistered"
        deviceLocal={makeDeviceLocal({ root: null })}
        deviceKeys={[]}
        localHost={makeLocalHost({ registered: null, running: false, heartbeat: null, allowedTools: null })}
        folderWaitStartedAt={null}
        onHostRegistered={vi.fn()}
        onSettleHost={vi.fn(async () => undefined)}
        onRecheck={vi.fn(async () => undefined)}
        onLater={onLater}
      />
    );

    const pwInput = document.querySelector<HTMLInputElement>('[data-testid="readiness-signing-password"]')!;
    const submitBtn = document.querySelector<HTMLButtonElement>('[data-testid="readiness-signing-submit"]')!;

    // 1) 취소(「나중에」) 시 비밀번호 즉시 비움.
    act(() => {
      setInputValue(pwInput, "CancelSecret-1111");
    });
    expect(pwInput.value).toBe("CancelSecret-1111");
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="readiness-later"]')?.click();
    });
    expect(pwInput.value).toBe("");
    expect(onLater).toHaveBeenCalledTimes(1);

    // 2) listDeviceKeys 대기 중 계정 전환 → register/rebind/bindRoot 후속 호출 0회 + 비밀번호 비움.
    act(() => {
      setInputValue(pwInput, "SwitchSecret-2222");
    });
    act(() => {
      submitBtn.click();
    });
    await waitFor(() => vi.mocked(listDeviceKeys).mock.calls.length === 1, "listDeviceKeys started");

    // 다른 계정·세대로 전환.
    mockState.claim = {
      slot: 2,
      generation: "gen-other",
      origin: "https://secret-other.example.test",
      workspaceId: "00000000-0000-7000-8000-000000000999",
      memberId: OTHER,
    };
    nextSessionEpoch();

    act(() => {
      resolveKeys([]);
    });
    await waitFor(
      () => document.querySelector('[data-testid="readiness-signing-error"]') !== null,
      "session changed error shown"
    );
    expect(registerRootDeviceKey).toHaveBeenCalledTimes(0);
    expect(rebindDeviceKey).toHaveBeenCalledTimes(0);
    expect(desktopDeviceKey.bindRoot).toHaveBeenCalledTimes(0);
    expect(pwInput.value).toBe("");

    // 3) 원래 계정으로 복구 뒤 서버 등록 실패 시에도 비밀번호를 비운다.
    mockState.claim = { slot: 1, generation: "gen-1", origin: ORIGIN, workspaceId: WS, memberId: ME };
    vi.mocked(listDeviceKeys).mockResolvedValueOnce([]);
    vi.mocked(registerRootDeviceKey).mockRejectedValueOnce(new Error("wrong_password"));
    act(() => {
      setInputValue(pwInput, "FailSecret-3333");
    });
    act(() => {
      submitBtn.click();
    });
    await waitFor(() => vi.mocked(registerRootDeviceKey).mock.calls.length === 1, "register attempted");
    await waitFor(() => pwInput.value === "", "password cleared on failure");
    expect(desktopDeviceKey.bindRoot).toHaveBeenCalledTimes(0);
  });

  it("High 2 · MA2 최초 등록(publicKey 없음)에서 create → register → bindRoot 순으로 돌며 Touch ID 취소 시 완료되지 않는다", async () => {
    const order: string[] = [];
    vi.mocked(desktopDeviceKey.create).mockImplementationOnce(async () => {
      order.push("create");
      return makeDeviceLocal({ root: null });
    });
    vi.mocked(listDeviceKeys).mockResolvedValueOnce([]);
    vi.mocked(registerRootDeviceKey).mockImplementationOnce(async () => {
      order.push("register");
      return makeRootKey();
    });
    vi.mocked(desktopDeviceKey.bindRoot).mockImplementationOnce(async () => {
      order.push("bindRoot");
      throw "device_key_cancelled";
    });

    const input = makeReadinessInput({
      signingDevice: {
        kind: "value",
        value: { local: makeDeviceLocal({ support: "absent", publicKey: null, root: null }), keys: [] },
      },
      hosts: [],
      localHost: {
        kind: "value",
        value: {
          status: makeLocalHost({ registered: null, running: false, heartbeat: null, allowedTools: null }),
          ownership: { kind: "none" },
        },
      },
    });
    const readiness = callReadiness(input);
    const progress = callReadinessStepProgress(readiness);

    renderNode(
      <OnboardingReadinessCard
        harness="claude"
        handle="owner1-claude"
        workspaceId={WS}
        memberId={ME}
        offline={false}
        readiness={readiness}
        progress={progress}
        signingState="unregistered"
        deviceLocal={makeDeviceLocal({ support: "absent", publicKey: null, root: null })}
        deviceKeys={[]}
        localHost={makeLocalHost({ registered: null, running: false, heartbeat: null, allowedTools: null })}
        folderWaitStartedAt={null}
        onHostRegistered={vi.fn()}
        onSettleHost={vi.fn(async () => undefined)}
        onRecheck={vi.fn(async () => undefined)}
        onLater={vi.fn()}
      />
    );

    const pwInput = document.querySelector<HTMLInputElement>('[data-testid="readiness-signing-password"]')!;
    act(() => {
      setInputValue(pwInput, "InitialSecret-4444");
    });
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="readiness-signing-submit"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="readiness-signing-error"]') !== null,
      "cancelled error shown"
    );
    expect(order).toEqual(["create", "register", "bindRoot"]);
    expect(document.querySelector('[data-testid="readiness-done-card"]')).toBeNull();
    expect(pwInput.value).toBe("");
  });

  it("High 3 · MA6 서명 미등록 상태에서도 타 계정 맥이면 등록 단추·요청 모두 0건이고, 맥 읽기 실패 시 재확인만 보인다", async () => {
    const saved: PersonalAgentSummary[] = [
      {
        id: "agent-claude-1",
        handle: "owner1-claude",
        displayName: "owner1-claude",
        harness: "claude_code",
        enabled: true,
        label: "개인",
      },
    ];
    const port = {
      list: vi.fn(async () => ({ state: "ok" as const, agents: saved })),
      enable: vi.fn(),
      disable: vi.fn(),
    };

    // 서명 기기 미등록 + 호스트 목록 비어 있음 + 이 맥은 다른 계정(slot 2)이 등록함.
    vi.mocked(desktopDeviceKey.status).mockResolvedValue(makeDeviceLocal({ root: null }));
    vi.mocked(listDeviceKeys).mockResolvedValue([]);
    vi.mocked(fetchWorkHosts).mockResolvedValue([]);
    vi.mocked(desktopWorkHost.status).mockResolvedValue(
      makeLocalHost({
        registered: {
          hostId: HOST,
          workspaceId: "00000000-0000-7000-8000-000000000999",
          ownerMemberId: OTHER,
          serverUrl: "https://secret-other.example.test",
          accountSlot: 2,
          accountGeneration: "gen-other",
        },
        allowedTools: null,
      })
    );

    const first = renderNode(<FirstAgentStage onContinue={vi.fn()} port={port} />);
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-action-claude"]')?.getAttribute("data-action") === "resume",
      "resume action visible"
    );
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="local-agent-action-claude"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="readiness-step-ma6-other"]') !== null,
      "MA6 other-account notice shown before signing step"
    );
    expect(document.querySelector('[data-testid="readiness-signing-submit"]')).toBeNull();
    expect(document.querySelector('[data-testid="readiness-host-register"]')).toBeNull();
    expect(registerRootDeviceKey).toHaveBeenCalledTimes(0);
    expect(desktopDeviceKey.bindRoot).toHaveBeenCalledTimes(0);
    expect(desktopWorkHost.register).toHaveBeenCalledTimes(0);
    const leaked = document.body.textContent ?? "";
    for (const secret of [
      "SecretOtherWorkspace",
      "SecretOtherUser",
      "secret-other@example.test",
      "secret-other.example.test",
      OTHER,
    ]) {
      expect(leaked).not.toContain(secret);
    }
    first.unmount();

    // 맥 상태 읽기 실패 시에도 등록 단추 0개, 재확인만 표시.
    vi.mocked(desktopWorkHost.status).mockRejectedValue(new Error("shell_unavailable"));
    const second = renderNode(<FirstAgentStage onContinue={vi.fn()} port={port} />);
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-action-claude"]')?.getAttribute("data-action") === "resume",
      "resume action visible on error"
    );
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="local-agent-action-claude"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="readiness-step-ma6-unknown"]') !== null,
      "ownership unknown recheck shown"
    );
    expect(document.querySelector('[data-testid="readiness-recheck"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="readiness-signing-submit"]')).toBeNull();
    expect(document.querySelector('[data-testid="readiness-host-register"]')).toBeNull();
    second.unmount();
  });

  it("High 4 · Medium 2 · 실제 OnboardingFlow 틀에서 주 단추 1개 유지, 도구 로그인 만료 시 행과 끝 화면 칩이 함께 내려간다", async () => {
    const saved: PersonalAgentSummary[] = [];
    mockState.flowPort.list.mockImplementation(async () => ({ state: "ok" as const, agents: [...saved] }));
    mockState.flowPort.enable.mockImplementation(async (harness: "claude_code" | "codex", alias: string) => {
      const created: PersonalAgentSummary = {
        id: "agent-claude-flow",
        handle: alias,
        displayName: alias,
        harness,
        enabled: true,
        label: "개인",
      };
      saved.push(created);
      return created;
    });

    vi.mocked(desktopDeviceKey.status).mockResolvedValue(makeDeviceLocal({ root: null }));
    vi.mocked(listDeviceKeys).mockResolvedValue([]);
    vi.mocked(desktopWorkHost.status).mockResolvedValue(
      makeLocalHost({ registered: null, running: false, heartbeat: null, allowedTools: null })
    );
    vi.mocked(fetchWorkHosts).mockResolvedValue([]);
    writeOnboardingFlowStep("local-agent");

    renderNode(<OnboardingFlow onLeave={vi.fn()} />);
    await pickOnlyClaude();
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state") === "logged_in",
      "flow claude connect ready"
    );

    // 「계속」 한 번이 별칭까지 잇고(#8091) 걸음 카드 MA2가 열린다.
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="onboarding-flow-next"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="readiness-signing-submit"]') !== null,
      "MA2 card open inside OnboardingFlow"
    );

    // Medium 2: 실제 온보딩 틀 전체(onboarding-flow)에서 주 단추(bg-primary)는 카드 등록 단추 1개뿐!
    const flowRoot = document.querySelector('[data-testid="onboarding-flow"]')!;
    await waitFor(() => {
      const primaries = [...flowRoot.querySelectorAll("button")].filter((btn) =>
        btn.className.includes("bg-primary")
      );
      return primaries.length === 1 && primaries[0]?.getAttribute("data-testid") === "readiness-signing-submit";
    }, "single primary button across entire OnboardingFlow");
    const flowNextBtn = document.querySelector<HTMLButtonElement>('[data-testid="onboarding-flow-next"]')!;
    expect(flowNextBtn.className.includes("bg-primary")).toBe(false);

    // MA9 완료 상태 도달 → 틀의 「계속」 1개가 주 단추, 끝 장에서 「연결됨」 칩 표시.
    vi.mocked(desktopDeviceKey.status).mockResolvedValue(makeDeviceLocal());
    vi.mocked(listDeviceKeys).mockResolvedValue([makeRootKey()]);
    vi.mocked(desktopWorkHost.status).mockResolvedValue(makeLocalHost());
    vi.mocked(fetchWorkHosts).mockResolvedValue([makeWorkHost()]);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(
      () => document.querySelector('[data-testid="agent-connect-done"]') !== null,
      "flow MA9 ready"
    );
    await waitFor(() => {
      const primaries = [...flowRoot.querySelectorAll("button")].filter((btn) =>
        btn.className.includes("bg-primary")
      );
      return primaries.length === 1 && primaries[0]?.getAttribute("data-testid") === "onboarding-flow-next";
    }, "flow next becomes sole primary when ready");

    act(() => {
      flowNextBtn.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="onboarding-done"]') !== null,
      "done step reached"
    );
    expect(document.querySelector('[data-testid="onboarding-done-connected"]')?.textContent).toContain(
      "@owner1-claude"
    );

    // 뒤로 돌아가 Claude Code 도구 로그인이 만료된 뒤 focus 재판정 → 행과 끝 장 모두에서 내려감!
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="onboarding-flow-back"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="first-agent-stage"]') !== null,
      "back to local-agent step"
    );
    vi.mocked(detectLocalTools).mockResolvedValue([
      { id: "claude", installed: true, auth: "needs_login" },
      { id: "codex", installed: true, auth: "logged_in" },
      { id: "grok", installed: false, auth: "unknown" },
      { id: "antigravity", installed: false, auth: "unknown" },
    ]);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(
      () =>
        document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state") ===
        "needs_login",
      "claude row dropped to needs_login"
    );
    // 다시 잇지 않고 지나간다.
    await pickOnlyClaude();
    act(() => {
      document.querySelector<HTMLInputElement>('[data-testid="agent-connect-pick-claude"]')?.click();
    });
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="onboarding-flow-next"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="onboarding-done"]') !== null,
      "done step reached after tool login expiry"
    );
    expect(document.querySelector('[data-testid="onboarding-done-connected"]')).toBeNull();
  });

  it("Medium 1 · 호스트 재조회 실패 시 이전 온라인 값을 버리고, 다시 열 때 갱신하며, 관리자 도구 차단을 반영한다", async () => {
    const saved: PersonalAgentSummary[] = [
      {
        id: "agent-claude-1",
        handle: "owner1-claude",
        displayName: "owner1-claude",
        harness: "claude_code",
        enabled: true,
        label: "개인",
      },
    ];
    const port = {
      list: vi.fn(async () => ({ state: "ok" as const, agents: saved })),
      enable: vi.fn(),
      disable: vi.fn(),
    };

    vi.mocked(desktopDeviceKey.status).mockResolvedValue(makeDeviceLocal());
    vi.mocked(listDeviceKeys).mockResolvedValue([makeRootKey()]);
    vi.mocked(desktopWorkHost.status).mockResolvedValue(makeLocalHost());
    vi.mocked(fetchWorkHosts).mockResolvedValue([makeWorkHost()]);

    renderNode(<FirstAgentStage onContinue={vi.fn()} port={port} />);
    await waitFor(
      () =>
        document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state") ===
        "connected",
      "initially connected"
    );

    // 1) 호스트 목록 재조회 실패 → 이전 온라인 값을 재사용하지 않고 미확인(steps_remaining)으로 내린다.
    vi.mocked(fetchWorkHosts).mockRejectedValueOnce(new Error("network_down"));
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(
      () =>
        document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state") ===
        "steps_remaining",
      "stale online host dropped on refetch error"
    );

    // 2) 「이어서 하기」로 카드를 다시 열 때 재조회(fetchWorkHosts)가 실제로 다시 나간다.
    const callsBeforeResume = vi.mocked(fetchWorkHosts).mock.calls.length;
    vi.mocked(fetchWorkHosts).mockResolvedValue([makeWorkHost()]);
    vi.mocked(fetchWorkToolProfiles).mockResolvedValue([
      { toolKey: "claude", enabled: false },
      { toolKey: "codex", enabled: true },
    ]);
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="local-agent-action-claude"]')?.click();
    });
    await waitFor(
      () => vi.mocked(fetchWorkHosts).mock.calls.length > callsBeforeResume,
      "reopening card triggers fresh refetch"
    );

    // 3) 관리자가 claude 도구 프로필을 꺼 둔 경우: tool_profile_disabled 안내 + 등록 단추 0개.
    await waitFor(
      () => document.querySelector('[data-testid="readiness-step-ma6-tool-profile"]') !== null,
      "admin tool profile disabled notice shown"
    );
    expect(document.querySelector('[data-testid="readiness-signing-submit"]')).toBeNull();
    expect(document.querySelector('[data-testid="readiness-host-register"]')).toBeNull();
  });

  it("Medium 3 · 영어 화면(en-US)에서 호스트 등록 거절·시간 초과·서명 취소 오류에도 한글이 0글자다", async () => {
    const input = makeReadinessInput({
      hosts: [],
      localHost: {
        kind: "value",
        value: {
          status: makeLocalHost({ registered: null, running: false, heartbeat: null, allowedTools: null }),
          ownership: { kind: "none" },
        },
      },
    });
    const readiness = callReadiness(input);
    const progress = callReadinessStepProgress(readiness);

    for (const code of ["register_failed: denied", "timeout", "no_acp_adapter"]) {
      vi.mocked(desktopWorkHost.register).mockRejectedValueOnce(code);
      const rendered = renderNode(
        <OnboardingReadinessCard
          harness="claude"
          handle="owner1-claude"
          workspaceId={WS}
          memberId={ME}
          offline={false}
          readiness={readiness}
          progress={progress}
          signingState="bound"
          deviceLocal={makeDeviceLocal()}
          deviceKeys={[makeRootKey()]}
          localHost={makeLocalHost({ registered: null, running: false, heartbeat: null, allowedTools: null })}
          folderWaitStartedAt={null}
          onHostRegistered={vi.fn()}
          onSettleHost={vi.fn(async () => undefined)}
          onRecheck={vi.fn(async () => undefined)}
          onLater={vi.fn()}
        />,
        enAppLocale
      );
      act(() => {
        document.querySelector<HTMLButtonElement>('[data-testid="readiness-host-register"]')?.click();
      });
      await waitFor(
        () => document.querySelector('[data-testid="readiness-host-error"]') !== null,
        `en-US error rendered for ${code}`
      );
      const errText = document.querySelector('[data-testid="readiness-host-error"]')?.textContent ?? "";
      expect(errText.trim().length, code).toBeGreaterThan(0);
      expect(errText, `Korean leaked in en-US error (${code}): ${errText}`).not.toMatch(/[가-힣]/);
      rendered.unmount();
    }
  });
});

describe("r2 재검수 회귀 — High 3·4 및 승격 전 Medium A·B·C", () => {
  it("High 3 (r2) · 내 다른 실행 자리가 있어도 이 맥이 타 계정 소유·미확인·손상이면 등록 단추·요청 모두 0건, 내 맥이면 등록 가능", async () => {
    const saved: PersonalAgentSummary[] = [
      {
        id: "agent-claude-1",
        handle: "owner1-claude",
        displayName: "owner1-claude",
        harness: "claude_code",
        enabled: true,
        label: "개인",
      },
    ];
    const port = {
      list: vi.fn(async () => ({ state: "ok" as const, agents: saved })),
      enable: vi.fn(),
      disable: vi.fn(),
    };
    const myOtherMac = makeWorkHost({ id: "00000000-0000-7000-8000-00000000f099", displayName: "Office Mac" });

    // 1) 서명 미등록 + 내 다른 맥이 서버 목록에 있음 + 이 맥은 타 계정(slot 2) 소유 -> 타 계정 안내만, 두 등록 단추·요청 모두 0건.
    vi.mocked(desktopDeviceKey.status).mockResolvedValue(makeDeviceLocal({ root: null }));
    vi.mocked(listDeviceKeys).mockResolvedValue([]);
    vi.mocked(fetchWorkHosts).mockResolvedValue([myOtherMac]);
    vi.mocked(desktopWorkHost.status).mockResolvedValue(
      makeLocalHost({
        registered: {
          hostId: HOST,
          workspaceId: "00000000-0000-7000-8000-000000000999",
          ownerMemberId: OTHER,
          serverUrl: "https://secret-other.example.test",
          accountSlot: 2,
          accountGeneration: "gen-other",
        },
        allowedTools: null,
      })
    );

    const caseOther = renderNode(<FirstAgentStage onContinue={vi.fn()} port={port} />);
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-action-claude"]')?.getAttribute("data-action") === "resume",
      "other account with my other host shows resume"
    );
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="local-agent-action-claude"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="readiness-step-ma6-other"]') !== null,
      "MA6 other-account notice shown even with another Mac of mine"
    );
    expect(document.querySelector('[data-testid="readiness-signing-submit"]')).toBeNull();
    expect(document.querySelector('[data-testid="readiness-host-register"]')).toBeNull();
    expect(registerRootDeviceKey).toHaveBeenCalledTimes(0);
    expect(desktopDeviceKey.bindRoot).toHaveBeenCalledTimes(0);
    expect(desktopWorkHost.register).toHaveBeenCalledTimes(0);
    caseOther.unmount();

    // 2) 같은 hostId인데 소유 기록만 손상(ownerRecordUnreadable) + 나머지 전부 정상 -> 절대 ready 아님, 재확인만 표시.
    vi.mocked(desktopDeviceKey.status).mockResolvedValue(makeDeviceLocal());
    vi.mocked(listDeviceKeys).mockResolvedValue([makeRootKey()]);
    vi.mocked(fetchWorkHosts).mockResolvedValue([makeWorkHost()]);
    vi.mocked(desktopWorkHost.status).mockResolvedValue(
      makeLocalHost({
        registered: {
          hostId: HOST,
          workspaceId: WS,
          ownerMemberId: ME,
          serverUrl: ORIGIN,
          ownerRecordUnreadable: true,
        },
      })
    );
    const caseUnreadableOwner = renderNode(<FirstAgentStage onContinue={vi.fn()} port={port} />);
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-action-claude"]')?.getAttribute("data-action") === "resume",
      "unreadable owner record never reports connected"
    );
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="local-agent-action-claude"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="readiness-step-ma6-unknown"]') !== null,
      "unreadable owner shows recheck only"
    );
    expect(document.querySelector('[data-testid="readiness-done-card"]')).toBeNull();
    expect(document.querySelector('[data-testid="readiness-signing-submit"]')).toBeNull();
    expect(document.querySelector('[data-testid="readiness-host-register"]')).toBeNull();
    caseUnreadableOwner.unmount();

    // 3) 양성 대조: 이 맥이 미등록(타 계정 아님) + 내 다른 맥이 서버에 있음 -> 내 맥에서는 서명 기기 등록이 정상 열린다.
    vi.mocked(desktopDeviceKey.status).mockResolvedValue(makeDeviceLocal({ root: null }));
    vi.mocked(listDeviceKeys).mockResolvedValue([]);
    vi.mocked(fetchWorkHosts).mockResolvedValue([myOtherMac]);
    vi.mocked(desktopWorkHost.status).mockResolvedValue(
      makeLocalHost({ registered: null, running: false, heartbeat: null, allowedTools: null })
    );
    const caseOwnMac = renderNode(<FirstAgentStage onContinue={vi.fn()} port={port} />);
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-action-claude"]')?.getAttribute("data-action") === "resume",
      "own mac shows resume"
    );
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="local-agent-action-claude"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="readiness-signing-submit"]') !== null,
      "own mac can open signing registration"
    );
    caseOwnMac.unmount();
  });

  it("High 4a (r2) · 마지막 화면(OnboardingDoneStep)에서 바로 복귀해도 정상은 유지되고, 만료·미확인·로컬 정지는 즉시 사라진다", async () => {
    const saved: PersonalAgentSummary[] = [
      {
        id: "agent-claude-done",
        handle: "owner1-claude",
        displayName: "owner1-claude",
        harness: "claude_code",
        enabled: true,
        label: "개인",
      },
    ];
    mockState.flowPort.list.mockImplementation(async () => ({ state: "ok" as const, agents: [...saved] }));
    vi.mocked(desktopDeviceKey.status).mockResolvedValue(makeDeviceLocal());
    vi.mocked(listDeviceKeys).mockResolvedValue([makeRootKey()]);
    vi.mocked(desktopWorkHost.status).mockResolvedValue(makeLocalHost());
    vi.mocked(fetchWorkHosts).mockResolvedValue([makeWorkHost()]);
    writeOnboardingFlowStep("local-agent");

    const rendered = renderNode(<OnboardingFlow onLeave={vi.fn()} />);
    await pickOnlyClaude();
    await waitFor(
      () =>
        document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state") ===
        "connected",
      "initially connected on local-agent"
    );
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="onboarding-flow-next"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="onboarding-done-connected"]') !== null,
      "done step shows connected chip"
    );

    // 1) 정상 상태에서 마지막 화면에 바로 복귀(focus) -> 칩 유지.
    const detectCallsBefore = vi.mocked(detectLocalTools).mock.calls.length;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(
      () => vi.mocked(detectLocalTools).mock.calls.length > detectCallsBefore,
      "done step re-checked local tools on focus"
    );
    expect(document.querySelector('[data-testid="onboarding-done-connected"]')?.textContent).toContain(
      "@owner1-claude"
    );

    // 2) 뒤로 가지 않고 마지막 화면에서 Claude Code 로그인 만료 뒤 바로 복귀(focus) -> 칩 즉시 사라짐.
    vi.mocked(detectLocalTools).mockResolvedValue([
      { id: "claude", installed: true, auth: "needs_login" },
      { id: "codex", installed: true, auth: "logged_in" },
      { id: "grok", installed: false, auth: "unknown" },
      { id: "antigravity", installed: false, auth: "unknown" },
    ]);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(
      () => document.querySelector('[data-testid="onboarding-done-connected"]') === null,
      "done step chip removed immediately on login expiry without going back"
    );
    rendered.unmount();

    // 3) 미확인(조회 실패) 상태로 마지막 화면에서 바로 복귀 -> 칩 즉시 사라짐.
    vi.mocked(detectLocalTools).mockResolvedValue([
      { id: "claude", installed: true, auth: "logged_in" },
      { id: "codex", installed: true, auth: "logged_in" },
      { id: "grok", installed: false, auth: "unknown" },
      { id: "antigravity", installed: false, auth: "unknown" },
    ]);
    writeOnboardingFlowStep("local-agent");
    const second = renderNode(<OnboardingFlow onLeave={vi.fn()} />);
    await pickOnlyClaude();
    await waitFor(
      () =>
        document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state") ===
        "connected",
      "connected before unknown check"
    );
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="onboarding-flow-next"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="onboarding-done-connected"]') !== null,
      "done step chip shown before error"
    );
    vi.mocked(fetchWorkHosts).mockRejectedValueOnce(new Error("network_down"));
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(
      () => document.querySelector('[data-testid="onboarding-done-connected"]') === null,
      "done step chip removed on unknown/error"
    );
    second.unmount();
  });

  it("High 4b · 4c (r2) · 이 맥 실행 프로그램 정지(서버 online=true)는 host_offline이며, 별칭 생성 직후 서버가 빈 목록을 주면 완료로 올리지 않는다", async () => {
    // 4b: 서버 online=true(90초 창)여도 이 맥 workd가 running=false, heartbeat=null이면 host_offline.
    const saved: PersonalAgentSummary[] = [
      {
        id: "agent-claude-4b",
        handle: "owner1-claude",
        displayName: "owner1-claude",
        harness: "claude_code",
        enabled: true,
        label: "개인",
      },
    ];
    const port4b = {
      list: vi.fn(async () => ({ state: "ok" as const, agents: saved })),
      enable: vi.fn(),
      disable: vi.fn(),
    };
    vi.mocked(desktopDeviceKey.status).mockResolvedValue(makeDeviceLocal());
    vi.mocked(listDeviceKeys).mockResolvedValue([makeRootKey()]);
    vi.mocked(fetchWorkHosts).mockResolvedValue([makeWorkHost({ online: true })]);
    vi.mocked(desktopWorkHost.status).mockResolvedValue(
      makeLocalHost({ running: false, heartbeat: null })
    );

    const stoppedView = renderNode(<FirstAgentStage onContinue={vi.fn()} port={port4b} />);
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-action-claude"]')?.getAttribute("data-action") === "resume",
      "locally stopped host is not connected"
    );
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="local-agent-action-claude"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="readiness-host-start"]') !== null,
      "host_offline start button shown despite server online=true"
    );
    expect(document.querySelector('[data-testid="readiness-done-card"]')).toBeNull();
    stoppedView.unmount();

    // 4c: 별칭 생성 직후 서버가 빈 목록([])을 돌려주면 로컬 별칭을 살리지 않고 완료로 올리지 않는다.
    vi.mocked(desktopWorkHost.status).mockResolvedValue(makeLocalHost());
    mockState.flowPort.list.mockResolvedValue({ state: "ok", agents: [] });
    mockState.flowPort.enable.mockResolvedValue({
      id: "agent-phantom",
      handle: "owner1-claude",
      displayName: "owner1-claude",
      harness: "claude_code",
      enabled: true,
      label: "개인",
    });
    writeOnboardingFlowStep("local-agent");

    const emptyServer = renderNode(<OnboardingFlow onLeave={vi.fn()} />);
    await pickOnlyClaude();
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state") === "logged_in",
      "claude connect ready"
    );
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="onboarding-flow-next"]')?.click();
    });
    await waitFor(
      () => mockState.flowPort.list.mock.calls.length >= 2,
      "server list re-queried after alias creation"
    );
    expect(
      document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state")
    ).toBe("logged_in");
    expect(document.querySelector('[data-testid="agent-connect-done"]')).toBeNull();
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="onboarding-flow-next"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="onboarding-done"]') !== null,
      "done step reached"
    );
    expect(document.querySelector('[data-testid="onboarding-done-connected"]')).toBeNull();
    emptyServer.unmount();
  });

  it("Medium A (r2) · MA2 서명 기기 조회가 미확인이고 내 실행 자리가 없어도 MA3를 열지 않고 재확인만 보이며 등록 요청 0회", async () => {
    const saved: PersonalAgentSummary[] = [
      {
        id: "agent-claude-ma2-unknown",
        handle: "owner1-claude",
        displayName: "owner1-claude",
        harness: "claude_code",
        enabled: true,
        label: "개인",
      },
    ];
    const port = {
      list: vi.fn(async () => ({ state: "ok" as const, agents: saved })),
      enable: vi.fn(),
      disable: vi.fn(),
    };
    vi.mocked(desktopDeviceKey.status).mockRejectedValue(new Error("enclave_status_unavailable"));
    vi.mocked(listDeviceKeys).mockResolvedValue([]);
    vi.mocked(fetchWorkHosts).mockResolvedValue([]);
    vi.mocked(desktopWorkHost.status).mockResolvedValue(
      makeLocalHost({ registered: null, running: false, heartbeat: null, allowedTools: null })
    );

    const rendered = renderNode(<FirstAgentStage onContinue={vi.fn()} port={port} />);
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-action-claude"]')?.getAttribute("data-action") === "resume",
      "resume visible with unknown signing device"
    );
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="local-agent-action-claude"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="readiness-step-unknown"]') !== null,
      "MA2 unknown shows recheck only"
    );
    expect(
      document.querySelector('[data-testid="readiness-current-step"]')?.getAttribute("data-step")
    ).toBe("not_signing_device");
    expect(document.querySelector('[data-testid="readiness-host-register"]')).toBeNull();
    expect(document.querySelector('[data-testid="readiness-signing-submit"]')).toBeNull();
    expect(desktopWorkHost.register).toHaveBeenCalledTimes(0);
    rendered.unmount();
  });

  it("Medium B (r2) · 이 맥 소유 재조회 중에는 이전 미등록 캐시로 등록을 열지 않고, 일반 멤버는 도구 허용 한계 안내를 보인다", async () => {
    const saved: PersonalAgentSummary[] = [
      {
        id: "agent-claude-mb",
        handle: "owner1-claude",
        displayName: "owner1-claude",
        harness: "claude_code",
        enabled: true,
        label: "개인",
      },
    ];
    const port = {
      list: vi.fn(async () => ({ state: "ok" as const, agents: saved })),
      enable: vi.fn(),
      disable: vi.fn(),
    };

    // 1) QueryClient에 이전 미등록 캐시가 들어 있고 새 thisMac 조회가 대기 중이면 등록 단추를 열지 않는다.
    const primedClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    primedClient.setQueryData(
      THIS_MAC_QUERY_KEY,
      makeLocalHost({ registered: null, running: false, heartbeat: null, allowedTools: null })
    );
    let resolveFreshMac!: (status: LocalWorkHostStatus) => void;
    vi.mocked(desktopWorkHost.status).mockImplementation(
      () =>
        new Promise<LocalWorkHostStatus>((resolve) => {
          resolveFreshMac = resolve;
        })
    );
    vi.mocked(desktopDeviceKey.status).mockResolvedValue(makeDeviceLocal({ root: null }));
    vi.mocked(listDeviceKeys).mockResolvedValue([]);
    vi.mocked(fetchWorkHosts).mockResolvedValue([]);

    const fetchingView = renderNode(
      <FirstAgentStage onContinue={vi.fn()} port={port} />,
      koLocale,
      primedClient
    );
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-action-claude"]')?.getAttribute("data-action") === "resume",
      "resume available while thisMac refetch pending"
    );
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="local-agent-action-claude"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="readiness-step-ma6-unknown"]') !== null,
      "pending ownership refetch gates with unknown instead of stale unregistered cache"
    );
    expect(document.querySelector('[data-testid="readiness-signing-submit"]')).toBeNull();
    expect(document.querySelector('[data-testid="readiness-host-register"]')).toBeNull();

    // 새 소유 판정이 타 계정으로 끝나면 그대로 타 계정 안내로 전환(단 한 번도 등록 단추가 열리지 않음).
    act(() => {
      resolveFreshMac(
        makeLocalHost({
          registered: {
            hostId: HOST,
            workspaceId: "00000000-0000-7000-8000-000000000999",
            ownerMemberId: OTHER,
            serverUrl: "https://secret-other.example.test",
            accountSlot: 2,
            accountGeneration: "gen-other",
          },
          allowedTools: null,
        })
      );
    });
    await waitFor(
      () => document.querySelector('[data-testid="readiness-step-ma6-other"]') !== null,
      "settled to other-account notice"
    );
    expect(document.querySelector('[data-testid="readiness-signing-submit"]')).toBeNull();
    expect(document.querySelector('[data-testid="readiness-host-register"]')).toBeNull();
    fetchingView.unmount();

    // 2) 일반 멤버(member)는 관리자 API를 호출하지 않고(0회), 무한 재확인 대신 한계 안내와 「나중에」만 보인다.
    vi.mocked(fetchWorkToolProfiles).mockClear();
    vi.mocked(fetchRoster).mockResolvedValue([{ ...makeHuman(), role: "member" }]);
    vi.mocked(desktopDeviceKey.status).mockResolvedValue(makeDeviceLocal());
    vi.mocked(listDeviceKeys).mockResolvedValue([makeRootKey()]);
    vi.mocked(desktopWorkHost.status).mockResolvedValue(makeLocalHost());
    vi.mocked(fetchWorkHosts).mockResolvedValue([makeWorkHost()]);

    const memberView = renderNode(<FirstAgentStage onContinue={vi.fn()} port={port} />);
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-action-claude"]')?.getAttribute("data-action") === "resume",
      "member cannot self-verify tool profile so stays steps_remaining"
    );
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="local-agent-action-claude"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="readiness-step-ma6-tool-profile-member"]') !== null,
      "member sees explicit tool policy limit notice"
    );
    expect(fetchWorkToolProfiles).toHaveBeenCalledTimes(0);
    expect(document.querySelector('[data-testid="readiness-recheck"]')).toBeNull();
    expect(document.querySelector('[data-testid="readiness-later"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="readiness-done-card"]')).toBeNull();
    memberView.unmount();
  });

  function prepareCodexLogin() {
    mockState.flowPort.list.mockResolvedValue({
      state: "ok",
      agents: [{
        id: "agent-codex", handle: "owner1-codex", displayName: "Codex",
        harness: "codex", enabled: true, label: "개인",
      }],
    });
    vi.mocked(detectLocalTools).mockResolvedValue([
      { id: "claude", installed: false, auth: "unknown" },
      { id: "codex", installed: true, auth: "needs_login" },
    ]);
    vi.mocked(desktopDeviceKey.status).mockResolvedValue(makeDeviceLocal());
    vi.mocked(listDeviceKeys).mockResolvedValue([makeRootKey()]);
    vi.mocked(desktopWorkHost.status).mockResolvedValue(makeLocalHost());
    const heartbeat = (lastSeenAtMs: number, codex_login: boolean) => {
      vi.mocked(fetchWorkHosts).mockResolvedValue([makeWorkHost({ capabilities: { codex_login }, lastSeenAtMs })]);
    };
    heartbeat(10, false);
    vi.mocked(desktopPty.spawn).mockReset().mockResolvedValueOnce(1);
    vi.mocked(desktopPty.resize).mockResolvedValue(undefined);
    vi.mocked(desktopPty.kill).mockResolvedValue(undefined);
    return heartbeat;
  }

  it("선택한 원격 계정은 기존 설정 경로를 안내하고 전용 자리 로그인을 열지 않는다", async () => {
    prepareCodexLogin();
    writeAiDefaults({ remoteWork: { kind: "profile", harness: "codex", label: "Work" } });
    writeOnboardingFlowStep("local-agent");
    const flow = renderNode(<OnboardingFlow onLeave={vi.fn()} />);
    const get = (id: string) => document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
    await waitFor(() => !!get("agent-connect-pick-codex"), "codex tile");
    act(() => get("onboarding-flow-next")?.click());
    await waitFor(() => !!get("readiness-remote-login"), "remote settings");
    expect(get("readiness-remote-login")?.textContent).toBe("AI › 모델과 키 › 나만");
    expect(get("readiness-tool-login-open")).toBeNull();
    expect(get("readiness-recheck")).not.toBeNull();
    expect(desktopPty.spawn).not.toHaveBeenCalled();
    flow.unmount();
    writeAiDefaults({});
  });

  it("재진입에서도 터미널 종료 전 브라우저에서 돌아오면 새 알림으로 확인한다", async () => {
    const heartbeat = prepareCodexLogin();
    const view = renderNode(<FirstAgentStage mode="reentry" onContinue={vi.fn()} />);
    const get = (id: string) => document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
    await waitFor(() => get("local-agent-action-codex")?.dataset.action === "resume", "codex row");
    act(() => get("local-agent-action-codex")?.click());
    await waitFor(() => !!get("readiness-tool-login-open"), "login");
    act(() => get("readiness-tool-login-open")?.click());
    await waitFor(() => vi.mocked(desktopPty.spawn).mock.calls.length === 1, "dedicated login");
    heartbeat(11, true);
    act(() => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => !!get("readiness-done-card"), "confirmed on return");
    expect(desktopPty.kill).toHaveBeenCalledWith(1);
    view.unmount();
  });

  it("Codex는 직접 연 전용 로그인 뒤 새 알림으로만 완료하고 끝 장에서도 다시 확인한다", async () => {
    const heartbeat = prepareCodexLogin();
    writeOnboardingFlowStep("local-agent");
    const flow = renderNode(<OnboardingFlow onLeave={vi.fn()} />);
    const get = (id: string) => document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
    await waitFor(() => !!get("agent-connect-pick-codex"), "codex tile");
    act(() => get("onboarding-flow-next")?.click());
    await waitFor(() => !!get("readiness-tool-login-open"), "explicit login");
    expect(desktopPty.spawn).not.toHaveBeenCalled();
    act(() => get("readiness-tool-login-open")?.click());
    await waitFor(() => vi.mocked(desktopPty.spawn).mock.calls.length === 1, "dedicated login");
    const [request, , exit] = vi.mocked(desktopPty.spawn).mock.calls[0]!;
    expect(request.program).toEqual({ kind: "workHostCodexLogin", owner: { ...mockState.claim, hostId: HOST } });
    heartbeat(11, true);
    act(() => exit({ id: 1, code: 0, signal: null }));
    await waitFor(() => !!get("agent-connect-done"), "codex connected");
    act(() => get("onboarding-flow-next")?.click());
    await waitFor(() => !!get("onboarding-done-connected"), "confirmed on final page");
    heartbeat(10, true);
    act(() => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => !get("onboarding-done-connected"), "no stale success");
    flow.unmount();
  });

  it("Medium C (r2) · Codex 행은 실행 자리 미보고 상태에서 맥 기본 로그인만 바뀌어도 기본 로그인 대신 같은 미확인 안내로 이어진다", async () => {
    const saved: PersonalAgentSummary[] = [
      {
        id: "agent-codex-mc",
        handle: "owner1-codex",
        displayName: "owner1-codex",
        harness: "codex",
        enabled: true,
        label: "개인",
      },
    ];
    const port = {
      list: vi.fn(async () => ({ state: "ok" as const, agents: saved })),
      enable: vi.fn(),
      disable: vi.fn(),
    };
    vi.mocked(desktopDeviceKey.status).mockResolvedValue(makeDeviceLocal());
    vi.mocked(listDeviceKeys).mockResolvedValue([makeRootKey()]);
    vi.mocked(desktopWorkHost.status).mockResolvedValue(makeLocalHost());
    vi.mocked(fetchWorkHosts).mockResolvedValue([makeWorkHost()]);

    for (const auth of ["logged_in", "needs_login", "unknown"] as const) {
      vi.mocked(detectLocalTools).mockResolvedValue([
        { id: "claude", installed: true, auth: "logged_in" },
        { id: "codex", installed: true, auth },
        { id: "grok", installed: false, auth: "unknown" },
        { id: "antigravity", installed: false, auth: "unknown" },
      ]);
      const rendered = renderNode(<FirstAgentStage onContinue={vi.fn()} port={port} />);
      await waitFor(
        () =>
          document.querySelector('[data-testid="local-agent-action-codex"]')?.getAttribute("data-action") ===
          "resume",
        `codex row stays resume when Mac default auth=${auth}`
      );
      expect(
        document.querySelector('[data-testid="local-agent-tool-codex"]')?.getAttribute("data-row-state"),
        auth
      ).toBe("steps_remaining");
      act(() => {
        document.querySelector<HTMLButtonElement>('[data-testid="local-agent-action-codex"]')?.click();
      });
      await waitFor(
        () => document.querySelector('[data-testid="readiness-step-ma5-login"]') !== null,
        `codex card shows host tool_login unknown when Mac default auth=${auth}`
      );
      expect(document.querySelector('[data-testid="harness-login-dialog"]')).toBeNull();
      expect(document.querySelector('[data-testid="readiness-done-card"]')).toBeNull();
      expect(document.querySelector('[data-testid="readiness-step-ma5-login"]')?.textContent).toContain(
        koLocale.service.formatMessage(ONBOARDING_READINESS_KEYS.toolLoginUnknown)
      );
      expect(document.querySelector('[data-testid="readiness-tool-login-open"]')).toBeNull();
      vi.mocked(fetchWorkHosts).mockResolvedValue([makeWorkHost({ capabilities: { codex_login: false }, lastSeenAtMs: 1 })]);
      act(() => document.querySelector<HTMLButtonElement>('[data-testid="readiness-recheck"]')?.click());
      await waitFor(() => document.querySelector('[data-testid="readiness-tool-login-open"]') !== null, "login action");
      expect(desktopPty.spawn).not.toHaveBeenCalled();
      vi.mocked(fetchWorkHosts).mockResolvedValue([makeWorkHost({ capabilities: { codex_login: true }, lastSeenAtMs: 2 })]);
      act(() => document.querySelector<HTMLButtonElement>('[data-testid="readiness-recheck"]')?.click());
      await waitFor(() => document.querySelector('[data-testid="readiness-done-card"]') !== null, "ready from recheck");
      expect(document.querySelector('[data-testid="readiness-tool-login-open"]')).toBeNull();
      vi.mocked(fetchWorkHosts).mockResolvedValue([makeWorkHost()]);
      rendered.unmount();
    }
  });
});

describe("r3 보안 재검수 회귀 — High 3(MA6 소유 변경 시 진행 중 등록 중단) · High 4(MA9 재확인 중 완료 내림 · 오프라인 보류)", () => {
  it("High 3 (r3) · 같은 세션이라도 MA2 대기 중 맥 소유가 타 계정·미확인으로 바뀌면 등록·재연결·로컬 연결 호출 0회", async () => {
    const input = makeReadinessInput({
      signingDevice: { kind: "value", value: { local: makeDeviceLocal({ root: null }), keys: [] } },
      hosts: [],
      localHost: {
        kind: "value",
        value: {
          status: makeLocalHost({ registered: null, running: false, heartbeat: null, allowedTools: null }),
          ownership: { kind: "none" },
        },
      },
    });
    const readiness = callReadiness(input);
    const progress = callReadinessStepProgress(readiness);

    const otherMacStatus = makeLocalHost({
      registered: {
        hostId: HOST,
        workspaceId: "00000000-0000-7000-8000-000000000999",
        ownerMemberId: OTHER,
        serverUrl: "https://secret-other.example.test",
        accountSlot: 2,
        accountGeneration: "gen-other",
      },
      allowedTools: null,
    });

    // 1) 같은 세션에서 listDeviceKeys 대기 중 맥 소유가 타 계정으로 변경 → register/rebind/bindRoot 모두 0회.
    let resolveKeysOther!: (rows: DeviceKey[]) => void;
    vi.mocked(listDeviceKeys).mockImplementationOnce(
      () =>
        new Promise<DeviceKey[]>((resolve) => {
          resolveKeysOther = resolve;
        })
    );
    const cardOther = renderNode(
      <OnboardingReadinessCard
        harness="claude"
        handle="owner1-claude"
        workspaceId={WS}
        memberId={ME}
        offline={false}
        readiness={readiness}
        progress={progress}
        signingState="unregistered"
        deviceLocal={makeDeviceLocal({ root: null })}
        deviceKeys={[]}
        localHost={makeLocalHost({ registered: null, running: false, heartbeat: null, allowedTools: null })}
        folderWaitStartedAt={null}
        onHostRegistered={vi.fn()}
        onSettleHost={vi.fn(async () => undefined)}
        onRecheck={vi.fn(async () => undefined)}
        onLater={vi.fn()}
      />
    );
    const pw1 = document.querySelector<HTMLInputElement>('[data-testid="readiness-signing-password"]')!;
    const submit1 = document.querySelector<HTMLButtonElement>('[data-testid="readiness-signing-submit"]')!;
    act(() => {
      setInputValue(pw1, "OwnCheckSecret-1111");
    });
    act(() => {
      submit1.click();
    });
    await waitFor(() => vi.mocked(listDeviceKeys).mock.calls.length === 1, "listDeviceKeys started (other)");
    vi.mocked(desktopWorkHost.status).mockResolvedValue(otherMacStatus);
    act(() => {
      resolveKeysOther([]);
    });
    await waitFor(
      () => document.querySelector('[data-testid="readiness-signing-error"]') !== null,
      "ownership changed error shown on same session"
    );
    expect(registerRootDeviceKey).toHaveBeenCalledTimes(0);
    expect(rebindDeviceKey).toHaveBeenCalledTimes(0);
    expect(desktopDeviceKey.bindRoot).toHaveBeenCalledTimes(0);
    expect(pw1.value).toBe("");
    cardOther.unmount();

    // 2) 같은 세션에서 listDeviceKeys 대기 중 맥 소유 조회 실패(미확인) → register/rebind/bindRoot 모두 0회.
    vi.mocked(listDeviceKeys).mockClear();
    vi.mocked(desktopWorkHost.status).mockResolvedValue(
      makeLocalHost({ registered: null, running: false, heartbeat: null, allowedTools: null })
    );
    let resolveKeysUnknown!: (rows: DeviceKey[]) => void;
    vi.mocked(listDeviceKeys).mockImplementationOnce(
      () =>
        new Promise<DeviceKey[]>((resolve) => {
          resolveKeysUnknown = resolve;
        })
    );
    const cardUnknown = renderNode(
      <OnboardingReadinessCard
        harness="claude"
        handle="owner1-claude"
        workspaceId={WS}
        memberId={ME}
        offline={false}
        readiness={readiness}
        progress={progress}
        signingState="unregistered"
        deviceLocal={makeDeviceLocal({ root: null })}
        deviceKeys={[]}
        localHost={makeLocalHost({ registered: null, running: false, heartbeat: null, allowedTools: null })}
        folderWaitStartedAt={null}
        onHostRegistered={vi.fn()}
        onSettleHost={vi.fn(async () => undefined)}
        onRecheck={vi.fn(async () => undefined)}
        onLater={vi.fn()}
      />
    );
    const pw2 = document.querySelector<HTMLInputElement>('[data-testid="readiness-signing-password"]')!;
    const submit2 = document.querySelector<HTMLButtonElement>('[data-testid="readiness-signing-submit"]')!;
    act(() => {
      setInputValue(pw2, "OwnCheckSecret-2222");
    });
    act(() => {
      submit2.click();
    });
    await waitFor(() => vi.mocked(listDeviceKeys).mock.calls.length === 1, "listDeviceKeys started (unknown)");
    vi.mocked(desktopWorkHost.status).mockRejectedValue(new Error("shell_unavailable"));
    act(() => {
      resolveKeysUnknown([]);
    });
    await waitFor(
      () => document.querySelector('[data-testid="readiness-signing-error"]') !== null,
      "ownership unknown error shown on same session"
    );
    expect(registerRootDeviceKey).toHaveBeenCalledTimes(0);
    expect(rebindDeviceKey).toHaveBeenCalledTimes(0);
    expect(desktopDeviceKey.bindRoot).toHaveBeenCalledTimes(0);
    expect(pw2.value).toBe("");
    cardUnknown.unmount();

    // 3) 서버 등록 응답 대기 중 소유가 타 계정으로 바뀌면 로컬 연결(bindRoot) 직전에 중단(0회).
    vi.mocked(listDeviceKeys).mockClear();
    vi.mocked(registerRootDeviceKey).mockClear();
    vi.mocked(desktopDeviceKey.bindRoot).mockClear();
    vi.mocked(desktopWorkHost.status).mockResolvedValue(
      makeLocalHost({ registered: null, running: false, heartbeat: null, allowedTools: null })
    );
    vi.mocked(listDeviceKeys).mockResolvedValueOnce([]);
    let resolveRegister!: (row: DeviceKey) => void;
    vi.mocked(registerRootDeviceKey).mockImplementationOnce(
      () =>
        new Promise<DeviceKey>((resolve) => {
          resolveRegister = resolve;
        })
    );
    const cardBeforeBind = renderNode(
      <OnboardingReadinessCard
        harness="claude"
        handle="owner1-claude"
        workspaceId={WS}
        memberId={ME}
        offline={false}
        readiness={readiness}
        progress={progress}
        signingState="unregistered"
        deviceLocal={makeDeviceLocal({ root: null })}
        deviceKeys={[]}
        localHost={makeLocalHost({ registered: null, running: false, heartbeat: null, allowedTools: null })}
        folderWaitStartedAt={null}
        onHostRegistered={vi.fn()}
        onSettleHost={vi.fn(async () => undefined)}
        onRecheck={vi.fn(async () => undefined)}
        onLater={vi.fn()}
      />
    );
    const pw3 = document.querySelector<HTMLInputElement>('[data-testid="readiness-signing-password"]')!;
    const submit3 = document.querySelector<HTMLButtonElement>('[data-testid="readiness-signing-submit"]')!;
    act(() => {
      setInputValue(pw3, "OwnCheckSecret-3333");
    });
    act(() => {
      submit3.click();
    });
    await waitFor(
      () => vi.mocked(registerRootDeviceKey).mock.calls.length === 1,
      "registerRootDeviceKey started"
    );
    vi.mocked(desktopWorkHost.status).mockResolvedValue(otherMacStatus);
    act(() => {
      resolveRegister(makeRootKey());
    });
    await waitFor(
      () => document.querySelector('[data-testid="readiness-signing-error"]') !== null,
      "aborted before bindRoot when ownership changed"
    );
    expect(desktopDeviceKey.bindRoot).toHaveBeenCalledTimes(0);
    expect(pw3.value).toBe("");
    cardBeforeBind.unmount();

    // 4) 재연결(rebind) 경로에서도 signingContext 대기 중 소유가 바뀌면 signRebind/rebind/bindRoot 모두 0회.
    vi.mocked(listDeviceKeys).mockClear();
    vi.mocked(rebindDeviceKey).mockClear();
    vi.mocked(desktopDeviceKey.signRebind).mockClear();
    vi.mocked(desktopDeviceKey.bindRoot).mockClear();
    vi.mocked(desktopWorkHost.status).mockResolvedValue(
      makeLocalHost({ registered: null, running: false, heartbeat: null, allowedTools: null })
    );
    vi.mocked(listDeviceKeys).mockResolvedValueOnce([makeRootKey({ lineageLive: false })]);
    let resolveContext!: (ctx: SigningContext) => void;
    vi.mocked(fetchSigningContext).mockImplementationOnce(
      () =>
        new Promise<SigningContext>((resolve) => {
          resolveContext = resolve;
        })
    );
    const rebindReadiness = callReadiness(
      makeReadinessInput({
        signingDevice: {
          kind: "value",
          value: { local: makeDeviceLocal({ root: null }), keys: [makeRootKey({ lineageLive: false })] },
        },
        hosts: [],
        localHost: {
          kind: "value",
          value: {
            status: makeLocalHost({ registered: null, running: false, heartbeat: null, allowedTools: null }),
            ownership: { kind: "none" },
          },
        },
      })
    );
    const cardRebind = renderNode(
      <OnboardingReadinessCard
        harness="claude"
        handle="owner1-claude"
        workspaceId={WS}
        memberId={ME}
        offline={false}
        readiness={rebindReadiness}
        progress={callReadinessStepProgress(rebindReadiness)}
        signingState="rebind"
        deviceLocal={makeDeviceLocal({ root: null })}
        deviceKeys={[makeRootKey({ lineageLive: false })]}
        localHost={makeLocalHost({ registered: null, running: false, heartbeat: null, allowedTools: null })}
        folderWaitStartedAt={null}
        onHostRegistered={vi.fn()}
        onSettleHost={vi.fn(async () => undefined)}
        onRecheck={vi.fn(async () => undefined)}
        onLater={vi.fn()}
      />
    );
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="readiness-signing-submit"]')?.click();
    });
    await waitFor(
      () => vi.mocked(fetchSigningContext).mock.calls.length === 1,
      "fetchSigningContext started"
    );
    vi.mocked(desktopWorkHost.status).mockResolvedValue(otherMacStatus);
    act(() => {
      resolveContext({
        instanceId: "inst-1",
        serverTimeMs: 1_700_000_000_000,
        maxLifetimeMs: 60_000,
        maxClockSkewMs: 300_000,
        humanControlSignatureRequired: true,
        hostRegisterSignatureRequired: true,
        sessionId: "sess-rebind",
      });
    });
    await waitFor(
      () => document.querySelector('[data-testid="readiness-signing-error"]') !== null,
      "rebind aborted when ownership changed"
    );
    expect(desktopDeviceKey.signRebind).toHaveBeenCalledTimes(0);
    expect(rebindDeviceKey).toHaveBeenCalledTimes(0);
    expect(desktopDeviceKey.bindRoot).toHaveBeenCalledTimes(0);
    cardRebind.unmount();
  });

  it("High 3 (r3) · FirstAgentStage에서 기기 키 목록 대기 중 복귀해 타 계정 안내·조회 실패가 뜨면 후속 등록·키 연결 0회, 내 맥 유지 시 1회", async () => {
    const saved: PersonalAgentSummary[] = [
      {
        id: "agent-claude-r3",
        handle: "owner1-claude",
        displayName: "owner1-claude",
        harness: "claude_code",
        enabled: true,
        label: "개인",
      },
    ];
    const port = {
      list: vi.fn(async () => ({ state: "ok" as const, agents: saved })),
      enable: vi.fn(),
      disable: vi.fn(),
    };
    const freeMac = makeLocalHost({ registered: null, running: false, heartbeat: null, allowedTools: null });
    const otherMac = makeLocalHost({
      registered: {
        hostId: HOST,
        workspaceId: "00000000-0000-7000-8000-000000000999",
        ownerMemberId: OTHER,
        serverUrl: "https://secret-other.example.test",
        accountSlot: 2,
        accountGeneration: "gen-other",
      },
      allowedTools: null,
    });

    const runScenario = async (mode: "other" | "error" | "mine") => {
      vi.mocked(registerRootDeviceKey).mockClear();
      vi.mocked(rebindDeviceKey).mockClear();
      vi.mocked(desktopDeviceKey.bindRoot).mockClear();
      vi.mocked(desktopDeviceKey.status).mockResolvedValue(makeDeviceLocal({ root: null }));
      vi.mocked(fetchWorkHosts).mockResolvedValue([]);
      vi.mocked(desktopWorkHost.status).mockResolvedValue(freeMac);
      vi.mocked(listDeviceKeys).mockResolvedValue([]);
      vi.mocked(registerRootDeviceKey).mockResolvedValue(makeRootKey());
      vi.mocked(desktopDeviceKey.bindRoot).mockResolvedValue({
        status: makeDeviceLocal(),
        host: { state: "notRunning" },
      } as never);

      const view = renderNode(<FirstAgentStage onContinue={vi.fn()} port={port} />);
      await waitFor(
        () => document.querySelector('[data-testid="local-agent-action-claude"]')?.getAttribute("data-action") === "resume",
        `resume ready (${mode})`
      );
      act(() => {
        document.querySelector<HTMLButtonElement>('[data-testid="local-agent-action-claude"]')?.click();
      });
      await waitFor(
        () => document.querySelector('[data-testid="readiness-signing-password"]') !== null,
        `MA2 form visible (${mode})`
      );

      // 등록 제출 시 listDeviceKeys 응답을 보류한다.
      let resolveSubmitKeys!: (rows: DeviceKey[]) => void;
      vi.mocked(listDeviceKeys).mockImplementationOnce(
        () =>
          new Promise<DeviceKey[]>((resolve) => {
            resolveSubmitKeys = resolve;
          })
      );
      const listCallsBeforeSubmit = vi.mocked(listDeviceKeys).mock.calls.length;
      const pw = document.querySelector<HTMLInputElement>('[data-testid="readiness-signing-password"]')!;
      act(() => {
        setInputValue(pw, "InFlightSecret-9999");
      });
      act(() => {
        document.querySelector<HTMLButtonElement>('[data-testid="readiness-signing-submit"]')?.click();
      });
      await waitFor(
        () => vi.mocked(listDeviceKeys).mock.calls.length > listCallsBeforeSubmit,
        `submit listDeviceKeys in flight (${mode})`
      );

      // 대기 중 앱 복귀(focus) → 맥 소유 재판정.
      const macCallsBeforeFocus = vi.mocked(desktopWorkHost.status).mock.calls.length;
      if (mode === "other") {
        vi.mocked(desktopWorkHost.status).mockResolvedValue(otherMac);
      } else if (mode === "error") {
        vi.mocked(desktopWorkHost.status).mockRejectedValue(new Error("shell_unavailable"));
      } else {
        vi.mocked(desktopWorkHost.status).mockResolvedValue(freeMac);
      }
      act(() => {
        window.dispatchEvent(new Event("focus"));
      });
      if (mode === "other") {
        await waitFor(
          () => document.querySelector('[data-testid="readiness-step-ma6-other"]') !== null,
          "other-account notice shown while listDeviceKeys pending"
        );
      } else if (mode === "error") {
        await waitFor(
          () => document.querySelector('[data-testid="readiness-step-ma6-unknown"]') !== null,
          "unknown notice shown while listDeviceKeys pending"
        );
      } else {
        await waitFor(
          () =>
            vi.mocked(desktopWorkHost.status).mock.calls.length > macCallsBeforeFocus &&
            document.querySelector('[data-testid="readiness-signing-submit"]') !== null,
          "own Mac maintained after focus"
        );
      }
      expect(registerRootDeviceKey).toHaveBeenCalledTimes(0);
      expect(desktopDeviceKey.bindRoot).toHaveBeenCalledTimes(0);

      // 이제 보류했던 listDeviceKeys 응답을 돌려준다.
      act(() => {
        resolveSubmitKeys([]);
      });
      if (mode === "mine") {
        await waitFor(
          () => vi.mocked(desktopDeviceKey.bindRoot).mock.calls.length === 1,
          "own Mac completes register and bindRoot"
        );
        expect(registerRootDeviceKey).toHaveBeenCalledTimes(1);
        expect(desktopDeviceKey.bindRoot).toHaveBeenCalledTimes(1);
      } else {
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(registerRootDeviceKey).toHaveBeenCalledTimes(0);
        expect(rebindDeviceKey).toHaveBeenCalledTimes(0);
        expect(desktopDeviceKey.bindRoot).toHaveBeenCalledTimes(0);
      }
      view.unmount();
    };

    await runScenario("other");
    await runScenario("error");
    await runScenario("mine");
  });

  it("High 4 (r3) · 마지막 화면 복귀 재확인 중 한 응답을 보류하면 완료 칩부터 즉시 내리고, 같은 회차 전체 정상일 때만 복원한다", async () => {
    const saved: PersonalAgentSummary[] = [
      {
        id: "agent-claude-r3-done",
        handle: "owner1-claude",
        displayName: "owner1-claude",
        harness: "claude_code",
        enabled: true,
        label: "개인",
      },
    ];
    mockState.flowPort.list.mockImplementation(async () => ({ state: "ok" as const, agents: [...saved] }));
    vi.mocked(desktopDeviceKey.status).mockResolvedValue(makeDeviceLocal());
    vi.mocked(listDeviceKeys).mockResolvedValue([makeRootKey()]);
    vi.mocked(desktopWorkHost.status).mockResolvedValue(makeLocalHost());
    vi.mocked(fetchWorkHosts).mockResolvedValue([makeWorkHost()]);
    writeOnboardingFlowStep("local-agent");

    const flow = renderNode(<OnboardingFlow onLeave={vi.fn()} />);
    await pickOnlyClaude();
    await waitFor(
      () =>
        document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state") ===
        "connected",
      "connected on local-agent"
    );
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="onboarding-flow-next"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="onboarding-done-connected"]') !== null,
      "done step shows connected chip initially"
    );

    // 1) 정상 회차에서 fetchWorkHosts만 보류: 응답 대기 중에는 칩이 즉시 내려가고, 응답 완료 후 복원.
    let resolveHostsOk!: (hosts: WorkHost[]) => void;
    vi.mocked(fetchWorkHosts).mockImplementationOnce(
      () =>
        new Promise<WorkHost[]>((resolve) => {
          resolveHostsOk = resolve;
        })
    );
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(
      () => document.querySelector('[data-testid="onboarding-done-connected"]') === null,
      "chip cleared immediately while fetchWorkHosts is pending (healthy)"
    );
    act(() => {
      resolveHostsOk([makeWorkHost()]);
    });
    await waitFor(
      () =>
        document.querySelector('[data-testid="onboarding-done-connected"]')?.textContent?.includes("@owner1-claude") ??
        false,
      "chip restored once all required responses of the round succeed"
    );

    // 2) 만료 회차에서 Claude 로그인 만료가 이미 왔고 fetchWorkHosts만 보류: 대기 중에도 칩은 내려가 있고, 응답 뒤에도 복원 안 됨.
    vi.mocked(detectLocalTools).mockResolvedValue([
      { id: "claude", installed: true, auth: "needs_login" },
      { id: "codex", installed: true, auth: "logged_in" },
      { id: "grok", installed: false, auth: "unknown" },
      { id: "antigravity", installed: false, auth: "unknown" },
    ]);
    let resolveHostsExpired!: (hosts: WorkHost[]) => void;
    vi.mocked(fetchWorkHosts).mockImplementationOnce(
      () =>
        new Promise<WorkHost[]>((resolve) => {
          resolveHostsExpired = resolve;
        })
    );
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(
      () => document.querySelector('[data-testid="onboarding-done-connected"]') === null,
      "chip cleared immediately while fetchWorkHosts is pending (expired)"
    );
    act(() => {
      resolveHostsExpired([makeWorkHost()]);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.querySelector('[data-testid="onboarding-done-connected"]')).toBeNull();

    // 3) 이전 정상 회차 응답이 새 만료 회차 시작 뒤에 늦게 도착해도 칩을 복원하지 않는다.
    vi.mocked(detectLocalTools).mockResolvedValue([
      { id: "claude", installed: true, auth: "logged_in" },
      { id: "codex", installed: true, auth: "logged_in" },
      { id: "grok", installed: false, auth: "unknown" },
      { id: "antigravity", installed: false, auth: "unknown" },
    ]);
    let resolveRound1!: (hosts: WorkHost[]) => void;
    let resolveRound2!: (hosts: WorkHost[]) => void;
    vi.mocked(fetchWorkHosts)
      .mockImplementationOnce(
        () =>
          new Promise<WorkHost[]>((resolve) => {
            resolveRound1 = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<WorkHost[]>((resolve) => {
            resolveRound2 = resolve;
          })
      );
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    vi.mocked(detectLocalTools).mockResolvedValue([
      { id: "claude", installed: true, auth: "needs_login" },
      { id: "codex", installed: true, auth: "logged_in" },
      { id: "grok", installed: false, auth: "unknown" },
      { id: "antigravity", installed: false, auth: "unknown" },
    ]);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    act(() => {
      resolveRound1([makeWorkHost()]);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.querySelector('[data-testid="onboarding-done-connected"]')).toBeNull();
    act(() => {
      resolveRound2([makeWorkHost()]);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.querySelector('[data-testid="onboarding-done-connected"]')).toBeNull();
    flow.unmount();
  });

  it("High 4 (r3) · 연결 화면에서 서버 별칭 조회만 보류해도 행과 카드 완료 표시가 함께 내려가고 정상·빈 목록에 따라 일관되게 갈린다", async () => {
    const saved: PersonalAgentSummary[] = [
      {
        id: "agent-claude-r3-card",
        handle: "owner1-claude",
        displayName: "owner1-claude",
        harness: "claude_code",
        enabled: true,
        label: "개인",
      },
    ];
    const port = {
      list: vi.fn(async () => ({ state: "ok" as const, agents: [...saved] })),
      enable: vi.fn(),
      disable: vi.fn(),
    };
    vi.mocked(desktopDeviceKey.status).mockResolvedValue(makeDeviceLocal());
    vi.mocked(listDeviceKeys).mockResolvedValue([makeRootKey()]);
    // 처음에는 질문용 폴더가 없어 카드를 열어 둔 뒤, 곧 준비 완료(5/5) 상태로 올린다.
    vi.mocked(desktopWorkHost.status).mockResolvedValue(makeLocalHost());
    vi.mocked(fetchWorkHosts).mockResolvedValue([makeWorkHost({ defaultFolderId: undefined })]);

    const view = renderNode(<FirstAgentStage onContinue={vi.fn()} port={port} />);
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-action-claude"]')?.getAttribute("data-action") === "resume",
      "resume action available to open readiness card"
    );
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="local-agent-action-claude"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="onboarding-readiness-card"]') !== null,
      "readiness card open"
    );

    // 이제 모든 재료가 정상 → 행은 connected, 카드는 readiness-done-card (5 / 5).
    vi.mocked(fetchWorkHosts).mockResolvedValue([makeWorkHost()]);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(
      () =>
        document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state") ===
          "connected" &&
        document.querySelector('[data-testid="readiness-done-card"]') !== null,
      "row and card both ready before delayed alias recheck"
    );

    // 1) 서버 별칭 조회(port.list)만 보류하고 focus → 나머지 응답이 모두 끝나도 행과 카드 모두 완료 표시를 내린다(5/5 없음).
    const hostsBeforeAliasOk = vi.mocked(fetchWorkHosts).mock.calls.length;
    const detectBeforeAliasOk = vi.mocked(detectLocalTools).mock.calls.length;
    let resolveAliasOk!: (res: { state: "ok"; agents: PersonalAgentSummary[] }) => void;
    port.list.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveAliasOk = resolve;
        })
    );
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(
      () =>
        vi.mocked(fetchWorkHosts).mock.calls.length > hostsBeforeAliasOk &&
        vi.mocked(detectLocalTools).mock.calls.length > detectBeforeAliasOk,
      "other readiness checks started while alias query is held"
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state")
    ).toBe("steps_remaining");
    expect(document.querySelector('[data-testid="readiness-done-card"]')).toBeNull();
    expect(document.querySelector('[data-testid="onboarding-readiness-card"]')?.textContent ?? "").not.toContain(
      "5 / 5"
    );
    expect(document.querySelector('[data-testid="onboarding-readiness-card"]')?.textContent ?? "").not.toContain(
      koLocale.service.formatMessage(ONBOARDING_READINESS_KEYS.doneHeading)
    );

    // 보류된 별칭 조회가 정상으로 돌아오면 행과 카드가 함께 완료로 복원된다.
    act(() => {
      resolveAliasOk({ state: "ok", agents: [...saved] });
    });
    await waitFor(
      () =>
        document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state") ===
          "connected" &&
        document.querySelector('[data-testid="readiness-done-card"]') !== null,
      "both row and card restore ready once server alias resolves healthy"
    );

    // 2) 다시 서버 별칭 조회만 보류 후 빈 목록([])으로 응답 → 대기 중·응답 후 모두 완료 표시 없음.
    let resolveAliasEmpty!: (res: { state: "ok"; agents: PersonalAgentSummary[] }) => void;
    port.list.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveAliasEmpty = resolve;
        })
    );
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(
      () =>
        document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state") !==
          "connected" &&
        document.querySelector('[data-testid="readiness-done-card"]') === null,
      "both row and card drop ready while pending before empty alias response"
    );
    act(() => {
      resolveAliasEmpty({ state: "ok", agents: [] });
    });
    await waitFor(
      () =>
        document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state") ===
        "logged_in",
      "empty alias list leaves row logged_in and card closed"
    );
    expect(document.querySelector('[data-testid="readiness-done-card"]')).toBeNull();
    view.unmount();
  });

  it("High 4 (r3) · 오프라인으로 재조회가 보류되면 연결 화면 행·카드와 마지막 화면 칩 모두 이전 연결됨을 내린다", async () => {
    const saved: PersonalAgentSummary[] = [
      {
        id: "agent-claude-r3-offline",
        handle: "owner1-claude",
        displayName: "owner1-claude",
        harness: "claude_code",
        enabled: true,
        label: "개인",
      },
    ];
    mockState.flowPort.list.mockImplementation(async () => ({ state: "ok" as const, agents: [...saved] }));
    vi.mocked(desktopDeviceKey.status).mockResolvedValue(makeDeviceLocal());
    vi.mocked(listDeviceKeys).mockResolvedValue([makeRootKey()]);
    vi.mocked(desktopWorkHost.status).mockResolvedValue(makeLocalHost());
    vi.mocked(fetchWorkHosts).mockResolvedValue([makeWorkHost()]);

    try {
      // 1) 연결 화면에서 카드까지 열린 상태로 오프라인 보류(paused) → 행·카드·마지막 화면 보고 모두 연결됨 해제.
      vi.mocked(fetchWorkHosts).mockResolvedValue([makeWorkHost({ defaultFolderId: undefined })]);
      writeOnboardingFlowStep("local-agent");
      const stageFlow = renderNode(<OnboardingFlow onLeave={vi.fn()} />);
      await pickOnlyClaude();
      await waitFor(
        () =>
          document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state") ===
          "steps_remaining",
        "resume available to open card before going offline"
      );
      act(() => {
        document.querySelector<HTMLButtonElement>('[data-testid="onboarding-flow-next"]')?.click();
      });
      await waitFor(
        () => document.querySelector('[data-testid="onboarding-readiness-card"]') !== null,
        "card opened before offline check"
      );
      vi.mocked(fetchWorkHosts).mockResolvedValue([makeWorkHost()]);
      act(() => {
        window.dispatchEvent(new Event("focus"));
      });
      await waitFor(
        () =>
          document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state") ===
            "connected" &&
          document.querySelector('[data-testid="agent-connect-done"]') !== null,
        "row and card both connected before going offline"
      );
      act(() => {
        onlineManager.setOnline(false);
        window.dispatchEvent(new Event("focus"));
      });
      await waitFor(
        () =>
          document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state") !==
            "connected" &&
          document.querySelector('[data-testid="agent-connect-done"]') === null,
        "row and card both drop connected when offline pauses queries"
      );
      expect(document.querySelector('[data-testid="agent-connect-done"]')).toBeNull();
      act(() => {
        document.querySelector<HTMLButtonElement>('[data-testid="onboarding-flow-next"]')?.click();
      });
      await waitFor(
        () => document.querySelector('[data-testid="onboarding-done"]') !== null,
        "done step reached while offline"
      );
      expect(document.querySelector('[data-testid="onboarding-done-connected"]')).toBeNull();
      stageFlow.unmount();

      // 2) 온라인으로 마지막 화면에 들어간 뒤 오프라인 보류 → 칩 즉시 내리고, 온라인 복귀 뒤 정상일 때만 복원.
      act(() => {
        onlineManager.setOnline(true);
      });
      writeOnboardingFlowStep("local-agent");
      const doneFlow = renderNode(<OnboardingFlow onLeave={vi.fn()} />);
      await pickOnlyClaude();
      await waitFor(
        () =>
          document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state") ===
          "connected",
        "connected online before done step"
      );
      act(() => {
        document.querySelector<HTMLButtonElement>('[data-testid="onboarding-flow-next"]')?.click();
      });
      await waitFor(
        () => document.querySelector('[data-testid="onboarding-done-connected"]') !== null,
        "done chip shown online"
      );
      act(() => {
        onlineManager.setOnline(false);
        window.dispatchEvent(new Event("focus"));
      });
      await waitFor(
        () => document.querySelector('[data-testid="onboarding-done-connected"]') === null,
        "done chip removed when offline blocks recheck"
      );
      act(() => {
        onlineManager.setOnline(true);
      });
      await waitFor(
        () =>
          document.querySelector('[data-testid="onboarding-done-connected"]')?.textContent?.includes("@owner1-claude") ??
          false,
        "done chip restored once online recheck passes"
      );
      doneFlow.unmount();
    } finally {
      onlineManager.setOnline(true);
    }
  });
});

describe("r4 보안 재검수 회귀 — High 4 (MA9 창 복귀 없는 오프라인 끊김·복귀 · 겹친 재확인·늦은 응답 · 소유 조회 실패 뒤 회복)", () => {
  it("High 4 (r4) · 창 복귀 없이 오프라인이 되면 연결 화면 행·카드와 마지막 화면 칩이 즉시 내려가고, 창 복귀 없는 온라인 복귀는 최신 확인 결과에 따라 갈린다", async () => {
    const saved: PersonalAgentSummary[] = [
      {
        id: "agent-claude-r4-offline",
        handle: "owner1-claude",
        displayName: "owner1-claude",
        harness: "claude_code",
        enabled: true,
        label: "개인",
      },
    ];
    const healthyProbes: LocalToolProbe[] = [
      { id: "claude", installed: true, auth: "logged_in" },
      { id: "codex", installed: true, auth: "logged_in" },
      { id: "grok", installed: false, auth: "unknown" },
      { id: "antigravity", installed: false, auth: "unknown" },
    ];
    const expiredProbes: LocalToolProbe[] = [
      { id: "claude", installed: true, auth: "needs_login" },
      { id: "codex", installed: true, auth: "logged_in" },
      { id: "grok", installed: false, auth: "unknown" },
      { id: "antigravity", installed: false, auth: "unknown" },
    ];
    mockState.flowPort.list.mockImplementation(async () => ({ state: "ok" as const, agents: [...saved] }));
    vi.mocked(detectLocalTools).mockResolvedValue(healthyProbes);
    vi.mocked(desktopDeviceKey.status).mockResolvedValue(makeDeviceLocal());
    vi.mocked(listDeviceKeys).mockResolvedValue([makeRootKey()]);
    vi.mocked(desktopWorkHost.status).mockResolvedValue(makeLocalHost());

    const openConnectedStageWithCard = async () => {
      vi.mocked(fetchWorkHosts).mockResolvedValue([makeWorkHost({ defaultFolderId: undefined })]);
      writeOnboardingFlowStep("local-agent");
      const flow = renderNode(<OnboardingFlow onLeave={vi.fn()} />);
      await pickOnlyClaude();
      await waitFor(
        () =>
          document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state") ===
          "steps_remaining",
        "resume available to open card"
      );
      act(() => {
        document.querySelector<HTMLButtonElement>('[data-testid="onboarding-flow-next"]')?.click();
      });
      await waitFor(
        () => document.querySelector('[data-testid="onboarding-readiness-card"]') !== null,
        "readiness card open"
      );
      vi.mocked(fetchWorkHosts).mockResolvedValue([makeWorkHost()]);
      act(() => {
        window.dispatchEvent(new Event("focus"));
      });
      await waitFor(
        () =>
          document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state") ===
            "connected" &&
          document.querySelector('[data-testid="agent-connect-done"]') !== null,
        "row and card both ready"
      );
      return flow;
    };

    try {
      // 1) 연결 화면에서 창 복귀(focus) 없이 브라우저 offline 이벤트만 발생 →
      //    오프라인 안내가 뜨며 행·카드 완료 표시가 즉시 내려가고, 계속을 눌러도 마지막 화면에 연결됨 칩이 없다.
      const offlineStageFlow = await openConnectedStageWithCard();
      act(() => {
        window.dispatchEvent(new Event("offline"));
      });
      await waitFor(
        () =>
          document.querySelector('[data-testid="local-agent-offline"]') !== null &&
          document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state") !==
            "connected" &&
          document.querySelector('[data-testid="agent-connect-done"]') === null,
        "offline without focus immediately drops connected on row and card"
      );
      act(() => {
        document.querySelector<HTMLButtonElement>('[data-testid="onboarding-flow-next"]')?.click();
      });
      await waitFor(
        () => document.querySelector('[data-testid="onboarding-done"]') !== null,
        "done step entered while offline"
      );
      expect(document.querySelector('[data-testid="onboarding-done-connected"]')).toBeNull();
      offlineStageFlow.unmount();

      // 1b) 같은 틱에서 오프라인 전환과 마지막 화면 진입이 겹쳐도 마지막 화면 진입 시점에 완료 칩을 내린다.
      act(() => {
        window.dispatchEvent(new Event("online"));
        onlineManager.setOnline(true);
      });
      const sameTickFlow = await openConnectedStageWithCard();
      act(() => {
        window.dispatchEvent(new Event("offline"));
        document.querySelector<HTMLButtonElement>('[data-testid="onboarding-flow-next"]')?.click();
      });
      await waitFor(
        () => document.querySelector('[data-testid="onboarding-done"]') !== null,
        "done step entered in same tick as offline"
      );
      expect(document.querySelector('[data-testid="onboarding-done-connected"]')).toBeNull();
      sameTickFlow.unmount();

      // 2) 연결 화면에서 창 복귀 없이 오프라인 → 온라인 복귀 (만료 대조 vs 정상 대조).
      act(() => {
        window.dispatchEvent(new Event("online"));
        onlineManager.setOnline(true);
      });
      const recoveryStageFlow = await openConnectedStageWithCard();
      act(() => {
        window.dispatchEvent(new Event("offline"));
      });
      await waitFor(
        () =>
          document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state") !==
            "connected" &&
          document.querySelector('[data-testid="agent-connect-done"]') === null,
        "dropped connected on offline without focus"
      );

      // 2a) 만료 대조: 오프라인 사이 로그인 만료 → 온라인 복귀 중 대기 상태에서도, 완료 후에도 연결됨 없음.
      vi.mocked(detectLocalTools).mockResolvedValue(expiredProbes);
      let resolveHostsExpired!: (hosts: WorkHost[]) => void;
      vi.mocked(fetchWorkHosts).mockImplementationOnce(
        () =>
          new Promise<WorkHost[]>((resolve) => {
            resolveHostsExpired = resolve;
          })
      );
      const hostsBeforeOnlineExpired = vi.mocked(fetchWorkHosts).mock.calls.length;
      act(() => {
        window.dispatchEvent(new Event("online"));
      });
      await waitFor(
        () => vi.mocked(fetchWorkHosts).mock.calls.length > hostsBeforeOnlineExpired,
        "online recovery started fresh work-hosts check (expired)"
      );
      expect(
        document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state")
      ).not.toBe("connected");
      expect(document.querySelector('[data-testid="agent-connect-done"]')).toBeNull();
      act(() => {
        resolveHostsExpired([makeWorkHost()]);
      });
      await waitFor(
        () =>
          document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state") ===
          "needs_login",
        "expired login reflected after online recovery"
      );
      expect(document.querySelector('[data-testid="agent-connect-done"]')).toBeNull();

      // 2b) 정상 대조: 다시 오프라인 → 정상 로그인 상태로 온라인 복귀 → 응답 대기 중에는 보류, 완료 후 복원.
      vi.mocked(detectLocalTools).mockResolvedValue(healthyProbes);
      act(() => {
        window.dispatchEvent(new Event("offline"));
      });
      await waitFor(
        () => document.querySelector('[data-testid="local-agent-offline"]') !== null,
        "offline before healthy recovery"
      );
      let resolveHostsHealthy!: (hosts: WorkHost[]) => void;
      vi.mocked(fetchWorkHosts).mockImplementationOnce(
        () =>
          new Promise<WorkHost[]>((resolve) => {
            resolveHostsHealthy = resolve;
          })
      );
      const hostsBeforeOnlineHealthy = vi.mocked(fetchWorkHosts).mock.calls.length;
      act(() => {
        window.dispatchEvent(new Event("online"));
      });
      await waitFor(
        () => vi.mocked(fetchWorkHosts).mock.calls.length > hostsBeforeOnlineHealthy,
        "online recovery started fresh work-hosts check (healthy)"
      );
      expect(
        document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state")
      ).not.toBe("connected");
      expect(document.querySelector('[data-testid="agent-connect-done"]')).toBeNull();
      act(() => {
        resolveHostsHealthy([makeWorkHost()]);
      });
      await waitFor(
        () =>
          document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state") ===
            "connected" &&
          document.querySelector('[data-testid="agent-connect-done"]') !== null,
        "row and card restore after online recovery passes"
      );
      recoveryStageFlow.unmount();

      // 3) 마지막 화면에서 창 복귀 없이 오프라인 → 즉시 칩 사라짐 → 창 복귀 없이 온라인 복귀 (만료·정상 대조).
      vi.mocked(detectLocalTools).mockResolvedValue(healthyProbes);
      vi.mocked(fetchWorkHosts).mockResolvedValue([makeWorkHost()]);
      writeOnboardingFlowStep("local-agent");
      const doneFlow = renderNode(<OnboardingFlow onLeave={vi.fn()} />);
      await pickOnlyClaude();
      await waitFor(
        () =>
          document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state") ===
          "connected",
        "connected before entering done"
      );
      act(() => {
        document.querySelector<HTMLButtonElement>('[data-testid="onboarding-flow-next"]')?.click();
      });
      await waitFor(
        () => document.querySelector('[data-testid="onboarding-done-connected"]') !== null,
        "done chip shown online"
      );
      act(() => {
        window.dispatchEvent(new Event("offline"));
      });
      await waitFor(
        () => document.querySelector('[data-testid="onboarding-done-connected"]') === null,
        "done chip cleared immediately on offline without focus"
      );
      // 만료 대조
      vi.mocked(detectLocalTools).mockResolvedValue(expiredProbes);
      act(() => {
        window.dispatchEvent(new Event("online"));
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(document.querySelector('[data-testid="onboarding-done-connected"]')).toBeNull();
      // 정상 대조
      act(() => {
        window.dispatchEvent(new Event("offline"));
      });
      vi.mocked(detectLocalTools).mockResolvedValue(healthyProbes);
      act(() => {
        window.dispatchEvent(new Event("online"));
      });
      await waitFor(
        () =>
          document.querySelector('[data-testid="onboarding-done-connected"]')?.textContent?.includes("@owner1-claude") ??
          false,
        "done chip restored after online recovery without focus (healthy)"
      );
      doneFlow.unmount();
    } finally {
      act(() => {
        window.dispatchEvent(new Event("online"));
        onlineManager.setOnline(true);
      });
    }
  });

  it("High 4 (r4) · 연결 화면에서 두 번 연속 복귀가 겹치면 최신 도구 로그인 조회까지 마친 뒤에만 복원한다 (만료·정상 대조)", async () => {
    const saved: PersonalAgentSummary[] = [
      {
        id: "agent-claude-r4-overlap",
        handle: "owner1-claude",
        displayName: "owner1-claude",
        harness: "claude_code",
        enabled: true,
        label: "개인",
      },
    ];
    const healthyProbes: LocalToolProbe[] = [
      { id: "claude", installed: true, auth: "logged_in" },
      { id: "codex", installed: true, auth: "logged_in" },
      { id: "grok", installed: false, auth: "unknown" },
      { id: "antigravity", installed: false, auth: "unknown" },
    ];
    const expiredProbes: LocalToolProbe[] = [
      { id: "claude", installed: true, auth: "needs_login" },
      { id: "codex", installed: true, auth: "logged_in" },
      { id: "grok", installed: false, auth: "unknown" },
      { id: "antigravity", installed: false, auth: "unknown" },
    ];
    mockState.flowPort.list.mockImplementation(async () => ({ state: "ok" as const, agents: [...saved] }));
    vi.mocked(detectLocalTools).mockResolvedValue(healthyProbes);
    vi.mocked(desktopDeviceKey.status).mockResolvedValue(makeDeviceLocal());
    vi.mocked(listDeviceKeys).mockResolvedValue([makeRootKey()]);
    vi.mocked(desktopWorkHost.status).mockResolvedValue(makeLocalHost());

    const runOverlapCase = async (secondOutcome: "expired" | "healthy") => {
      vi.mocked(detectLocalTools).mockResolvedValue(healthyProbes);
      vi.mocked(fetchWorkHosts).mockResolvedValue([makeWorkHost({ defaultFolderId: undefined })]);
      writeOnboardingFlowStep("local-agent");
      const flow = renderNode(<OnboardingFlow onLeave={vi.fn()} />);
      await pickOnlyClaude();
      await waitFor(
        () =>
          document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state") ===
          "steps_remaining",
        `resume ready (${secondOutcome})`
      );
      act(() => {
        document.querySelector<HTMLButtonElement>('[data-testid="onboarding-flow-next"]')?.click();
      });
      await waitFor(
        () => document.querySelector('[data-testid="onboarding-readiness-card"]') !== null,
        `card open (${secondOutcome})`
      );
      vi.mocked(fetchWorkHosts).mockResolvedValue([makeWorkHost()]);
      act(() => {
        window.dispatchEvent(new Event("focus"));
      });
      await waitFor(
        () =>
          document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state") ===
            "connected" &&
          document.querySelector('[data-testid="agent-connect-done"]') !== null,
        `connected before overlapping focus (${secondOutcome})`
      );

      let resolveProbe1!: (probes: LocalToolProbe[]) => void;
      let resolveProbe2!: (probes: LocalToolProbe[]) => void;
      vi.mocked(detectLocalTools)
        .mockImplementationOnce(
          () =>
            new Promise<LocalToolProbe[]>((resolve) => {
              resolveProbe1 = resolve;
            })
        )
        .mockImplementationOnce(
          () =>
            new Promise<LocalToolProbe[]>((resolve) => {
              resolveProbe2 = resolve;
            })
        );
      const detectBefore = vi.mocked(detectLocalTools).mock.calls.length;

      // 첫 복귀로 1회차 도구 조회 시작(보류), 곧바로 두 번째 복귀가 겹친다.
      act(() => {
        window.dispatchEvent(new Event("focus"));
      });
      await waitFor(
        () => vi.mocked(detectLocalTools).mock.calls.length === detectBefore + 1,
        `first overlapping detectLocalTools started (${secondOutcome})`
      );
      act(() => {
        window.dispatchEvent(new Event("focus"));
      });
      await waitFor(
        () => vi.mocked(detectLocalTools).mock.calls.length === detectBefore + 2,
        `second overlapping detectLocalTools must not be skipped (${secondOutcome})`
      );

      // 1회차의 늦은 정상 응답이 먼저 도착해도 2회차가 끝나기 전에는 행·카드가 완료로 돌아가지 않는다.
      act(() => {
        resolveProbe1(healthyProbes);
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(
        document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state")
      ).not.toBe("connected");
      expect(document.querySelector('[data-testid="agent-connect-done"]')).toBeNull();

      // 이제 2회차(최신) 응답을 돌려준다.
      act(() => {
        resolveProbe2(secondOutcome === "expired" ? expiredProbes : healthyProbes);
      });

      if (secondOutcome === "expired") {
        await waitFor(
          () =>
            document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state") ===
            "needs_login",
          "second expired probe updates row to needs_login"
        );
        expect(document.querySelector('[data-testid="agent-connect-done"]')).toBeNull();
        act(() => {
          document.querySelector<HTMLButtonElement>('[data-testid="onboarding-flow-next"]')?.click();
        });
        await waitFor(
          () => document.querySelector('[data-testid="onboarding-done"]') !== null,
          "done step reached after expired overlap"
        );
        expect(document.querySelector('[data-testid="onboarding-done-connected"]')).toBeNull();
      } else {
        await waitFor(
          () =>
            document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state") ===
              "connected" &&
            document.querySelector('[data-testid="agent-connect-done"]') !== null,
          "second healthy probe restores connected row and done card"
        );
        act(() => {
          document.querySelector<HTMLButtonElement>('[data-testid="onboarding-flow-next"]')?.click();
        });
        await waitFor(
          () =>
            document.querySelector('[data-testid="onboarding-done-connected"]')?.textContent?.includes("@owner1-claude") ??
            false,
          "done chip shown after healthy second probe"
        );
      }
      flow.unmount();
    };

    await runOverlapCase("expired");
    await runOverlapCase("healthy");
  });

  it("High 4 (r4) · 소유 조회 실패 뒤 회복 중 늦은 정상 응답이 겹쳐도 최신 소유 판정 후에만 완료를 복원한다", async () => {
    const saved: PersonalAgentSummary[] = [
      {
        id: "agent-claude-r4-ownership",
        handle: "owner1-claude",
        displayName: "owner1-claude",
        harness: "claude_code",
        enabled: true,
        label: "개인",
      },
    ];
    const healthyProbes: LocalToolProbe[] = [
      { id: "claude", installed: true, auth: "logged_in" },
      { id: "codex", installed: true, auth: "logged_in" },
      { id: "grok", installed: false, auth: "unknown" },
      { id: "antigravity", installed: false, auth: "unknown" },
    ];
    const otherMac = makeLocalHost({
      registered: {
        hostId: HOST,
        serverUrl: "https://secret-other.example.test",
        workspaceId: "00000000-0000-7000-8000-000000000999",
        ownerMemberId: OTHER,
        accountSlot: 2,
        accountGeneration: "gen-other",
      },
    });
    mockState.flowPort.list.mockImplementation(async () => ({ state: "ok" as const, agents: [...saved] }));
    vi.mocked(detectLocalTools).mockResolvedValue(healthyProbes);
    vi.mocked(desktopDeviceKey.status).mockResolvedValue(makeDeviceLocal());
    vi.mocked(listDeviceKeys).mockResolvedValue([makeRootKey()]);
    vi.mocked(desktopWorkHost.status).mockResolvedValue(makeLocalHost());
    vi.mocked(fetchWorkHosts).mockResolvedValue([makeWorkHost({ defaultFolderId: undefined })]);

    writeOnboardingFlowStep("local-agent");
    const flow = renderNode(<OnboardingFlow onLeave={vi.fn()} />);
    await pickOnlyClaude();
    await waitFor(
      () =>
        document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state") ===
        "steps_remaining",
      "resume ready"
    );
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="onboarding-flow-next"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="onboarding-readiness-card"]') !== null,
      "card open"
    );
    vi.mocked(fetchWorkHosts).mockResolvedValue([makeWorkHost()]);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(
      () =>
        document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state") ===
          "connected" &&
        document.querySelector('[data-testid="agent-connect-done"]') !== null,
      "connected before ownership lookup failure"
    );

    // 1) 소유 조회 실패 → 완료 표시 즉시 내리고 MA6 unknown 안내.
    vi.mocked(desktopWorkHost.status).mockRejectedValue(new Error("shell_unavailable"));
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(
      () =>
        document.querySelector('[data-testid="readiness-step-ma6-unknown"]') !== null &&
        document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state") !==
          "connected" &&
        document.querySelector('[data-testid="agent-connect-done"]') === null,
      "ownership failure drops connected immediately"
    );

    // 2) 실패 뒤 회복 재확인 2회가 겹침: 1회차는 늦은 내 맥, 2회차는 타 계정 맥.
    let resolveMac1!: (status: LocalWorkHostStatus) => void;
    let resolveMac2!: (status: LocalWorkHostStatus) => void;
    vi.mocked(desktopWorkHost.status)
      .mockImplementationOnce(
        () =>
          new Promise<LocalWorkHostStatus>((resolve) => {
            resolveMac1 = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<LocalWorkHostStatus>((resolve) => {
            resolveMac2 = resolve;
          })
      );
    const macCallsBefore = vi.mocked(desktopWorkHost.status).mock.calls.length;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(
      () => vi.mocked(desktopWorkHost.status).mock.calls.length === macCallsBefore + 1,
      "first recovery ownership lookup started"
    );
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(
      () => vi.mocked(desktopWorkHost.status).mock.calls.length === macCallsBefore + 2,
      "second overlapping ownership lookup started"
    );
    // 1회차의 늦은 정상 응답이 먼저 와도 완료로 복원되지 않는다.
    act(() => {
      resolveMac1(makeLocalHost());
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state")
    ).not.toBe("connected");
    expect(document.querySelector('[data-testid="agent-connect-done"]')).toBeNull();

    // 2회차가 타 계정 맥으로 답하면 차단 안내를 보이고 끝 화면 칩도 없다.
    act(() => {
      resolveMac2(otherMac);
    });
    await waitFor(
      () => document.querySelector('[data-testid="readiness-step-ma6-other"]') !== null,
      "other-account Mac blocks readiness after overlap"
    );
    expect(
      document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state")
    ).not.toBe("connected");
    expect(document.querySelector('[data-testid="agent-connect-done"]')).toBeNull();

    // 3) 정상 대조: 내 맥으로 다시 확인하면 행·카드·마지막 화면 칩이 복원된다.
    vi.mocked(desktopWorkHost.status).mockResolvedValue(makeLocalHost());
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(
      () =>
        document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state") ===
          "connected" &&
        document.querySelector('[data-testid="agent-connect-done"]') !== null,
      "healthy Mac ownership restores connected row and card"
    );
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="onboarding-flow-next"]')?.click();
    });
    await waitFor(
      () =>
        document.querySelector('[data-testid="onboarding-done-connected"]')?.textContent?.includes("@owner1-claude") ??
        false,
      "done chip shown after healthy ownership recovery"
    );
    flow.unmount();
  });
});
