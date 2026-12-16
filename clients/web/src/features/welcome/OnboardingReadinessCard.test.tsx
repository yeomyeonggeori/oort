// @vitest-environment jsdom

import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { HashRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { waitFor as rtlWaitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PersonalAgentSummary } from "@momo/core/features/ai/harnessCard";
import type { DeviceKey } from "@momo/core/features/auth/deviceKeys";
import {
  fetchHumanControlSignatureRequired,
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

vi.mock("@/features/common/useOffline", () => ({
  useOffline: () => false,
}));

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
  return {
    ...actual,
    isDesktop: () => true,
    detectLocalTools: vi.fn(),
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
  vi.mocked(desktopWorkHost.status).mockResolvedValue(
    makeLocalHost({ registered: null, running: false, heartbeat: null, allowedTools: null })
  );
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
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-action-claude"]')?.getAttribute("data-action") === "connect",
      "flow claude connect ready"
    );

    // 별칭 연결 → 걸음 카드 MA2 열림.
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="local-agent-action-claude"]')?.click();
    });
    await waitFor(() => document.querySelector('[data-testid="local-agent-alias-confirm"]') !== null, "alias dialog");
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="local-agent-alias-confirm"]')?.click();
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
      () => document.querySelector('[data-testid="readiness-done-card"]') !== null,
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
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-action-claude"]')?.getAttribute("data-action") === "connect",
      "claude connect ready"
    );
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="local-agent-action-claude"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-alias-confirm"]') !== null,
      "alias dialog open"
    );
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="local-agent-alias-confirm"]')?.click();
    });
    await waitFor(
      () => document.querySelector('[data-testid="local-agent-alias-dialog"]') === null,
      "alias dialog closed"
    );
    await waitFor(
      () => mockState.flowPort.list.mock.calls.length >= 2,
      "server list re-queried after alias creation"
    );
    expect(
      document.querySelector('[data-testid="local-agent-tool-claude"]')?.getAttribute("data-row-state")
    ).toBe("logged_in");
    expect(document.querySelector('[data-testid="readiness-done-card"]')).toBeNull();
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
      rendered.unmount();
    }
  });
});
