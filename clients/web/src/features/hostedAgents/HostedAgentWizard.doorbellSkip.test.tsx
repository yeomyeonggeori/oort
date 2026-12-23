// @vitest-environment jsdom

import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  disconnectHostedConnection,
  getHostedConnection,
  listHostedConnections,
  registerHostedDoorbell,
  ringHostedDoorbell,
} from "@momo/core/features/hostedAgents/api";
import { HOSTED_AGENT_PORT_AUDIENCE } from "@momo/core/features/hostedAgents/model";
import { catalog as koCatalog } from "@momo/core/i18n/generated/ko-KR";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale } from "@/i18n/localeStore";
import { HostedAgentWizard } from "./HostedAgentWizard";

vi.mock("@momo/core/features/hostedAgents/api", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@momo/core/features/hostedAgents/api")>();
  return {
    ...actual,
    listHostedConnections: vi.fn(),
    getHostedConnection: vi.fn(),
    disconnectHostedConnection: vi.fn(),
    registerHostedDoorbell: vi.fn(),
    unregisterHostedDoorbell: vi.fn(),
    ringHostedDoorbell: vi.fn(),
  };
});

vi.mock("@momo/core/features/settings/api", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@momo/core/features/settings/api")>();
  return {
    ...actual,
    fetchWorkspace: vi.fn(async () => ({
      id: WS,
      slug: "test",
      name: "테스트",
      updatedAtMs: 0,
      roleLabels: {},
      welcomeAgentMemberId: null,
      welcomePrompt: "",
    })),
  };
});

vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return {
    ...actual,
    fetchRoster: vi.fn(async () => [
      {
        id: AGENT,
        displayName: "그록봇",
        handle: "grokbot",
        kind: "agent",
        role: "member",
        status: "active",
      },
    ]),
    listChannels: vi.fn(async () => []),
  };
});

vi.mock("@/features/common/useOffline", () => ({
  useOffline: () => false,
}));

const WS = "00000000-0000-7000-8000-000000000001";
const CONN = "00000000-0000-7000-8000-0000000000c1";
const AGENT = "00000000-0000-7000-8000-0000000000a1";

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};

let root: Root | null = null;
let host: HTMLElement | null = null;
let queryClient: QueryClient;

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  vi.clearAllMocks();
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
});

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  if (host) {
    host.remove();
    host = null;
  }
  queryClient.clear();
});

const SESSION: SessionContextValue = {
  workspaceId: WS,
  session: {
    token: "tok",
    member: {
      id: "00000000-0000-7000-8000-000000000099",
      displayName: "관리자",
      kind: "human",
      role: "owner",
    },
    workspace: { id: WS, slug: "test", name: "테스트" },
  },
  signOut: vi.fn(),
  switchWorkspace: vi.fn(),
  refreshSession: vi.fn(),
} as unknown as SessionContextValue;

function renderTree(element: ReactElement) {
  if (!host) {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  }
  act(() => {
    root!.render(element);
  });
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 60; i += 1) {
    if (check()) return;
    await flush();
  }
  throw new Error(`waitFor ${label}: ${document.body.textContent ?? ""}`);
}

function setInputValue(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value"
  )?.set;
  act(() => {
    setter?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

describe("HostedAgentWizard 여섯째 걸음 초인종 건너뛰기 (#7467)", () => {
  it("연결됨 다음 여섯째 걸음에서 준비물 셋을 안내하고 건너뛰면 연결이 유지되며 시험 요청은 0회다", async () => {
    const locale = await createAppLocale(
      {
        readPreference: () => "ko-KR",
        writePreference: () => undefined,
        readDevice: () => ({ languages: ["ko-KR"], timeZone: "Asia/Seoul" }),
      },
      { loadCatalog: async () => koCatalog, applyLang: () => undefined }
    );
    const activeConn = {
      id: CONN,
      agentMemberId: AGENT,
      status: "active",
      authMode: "static_bearer",
      audience: HOSTED_AGENT_PORT_AUDIENCE,
      approvedChannelIds: [],
      approvedScopes: ["agent:port:connect"],
      createdAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_000_000,
    };
    vi.mocked(listHostedConnections).mockResolvedValue({ connections: [activeConn] });
    vi.mocked(getHostedConnection).mockResolvedValue({
      connection: activeConn,
      cleanupArtifacts: [],
    });
    const onOpenChange = vi.fn();

    renderTree(
      <LocaleProvider locale={locale}>
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <SessionProvider value={SESSION}>
              <HostedAgentWizard
                open={true}
                onOpenChange={onOpenChange}
                launch={{
                  presetId: "generic",
                  displayName: "그록봇",
                  handle: "grokbot",
                  connectionId: CONN,
                }}
              />
            </SessionProvider>
          </QueryClientProvider>
        </MemoryRouter>
      </LocaleProvider>
    );
    await waitFor(
      () => document.querySelector('[data-testid="hosted-wizard-open-doorbell"]') !== null,
      "open-doorbell button"
    );

    // 5단계(연결됨)에서 6단계 열기 버튼이 보인다
    const openDoorbell = document.querySelector(
      '[data-testid="hosted-wizard-open-doorbell"]'
    ) as HTMLElement | null;
    expect(openDoorbell).not.toBeNull();
    expect(openDoorbell?.textContent).toContain("초인종");

    act(() => {
      openDoorbell!.click();
    });
    await flush();

    // 6단계 초인종 화면 진입, 준비물 3가지와 미확인 안내만 보이고 등록 양식은 가린다 (#7989)
    const step6 = document.querySelector('[data-testid="hosted-wizard-doorbell-step"]');
    expect(step6).not.toBeNull();
    expect(document.querySelector('[data-testid="hosted-doorbell-precheck"]')).toBeNull();
    expect(document.querySelector('[data-testid="hosted-doorbell-empty"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="hosted-doorbell-form"]')).toBeNull();
    expect(document.querySelector('[data-testid="hosted-doorbell-url"]')).toBeNull();
    expect(document.querySelector('[data-testid="hosted-doorbell-secret"]')).toBeNull();
    expect(document.querySelector('[data-testid="hosted-doorbell-register"]')).toBeNull();
    // 네 번째(초인종)가 지금 단계다.
    expect(
      document.querySelector('[data-testid="hosted-step-rail"] [aria-current="step"]')?.textContent
    ).toContain("4");

    // 건너뛰기 클릭 → 연결 유지(disconnect 0회), 시험 요청 0회, 등록 0회
    const skipBtn = document.querySelector(
      '[data-testid="hosted-doorbell-skip"]'
    ) as HTMLElement | null;
    expect(skipBtn).not.toBeNull();
    expect(skipBtn?.textContent).toBe("건너뛰기");

    act(() => {
      skipBtn!.click();
    });
    await flush();

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(ringHostedDoorbell).not.toHaveBeenCalled();
    expect(registerHostedDoorbell).not.toHaveBeenCalled();
    expect(disconnectHostedConnection).not.toHaveBeenCalled();
  });

  it("초인종 등록이 진행 중일 때는 건너뛰기를 잠그고, 성공하면 완료 버튼으로 바뀐다", async () => {
    const locale = await createAppLocale(
      {
        readPreference: () => "ko-KR",
        writePreference: () => undefined,
        readDevice: () => ({ languages: ["ko-KR"], timeZone: "Asia/Seoul" }),
      },
      { loadCatalog: async () => koCatalog, applyLang: () => undefined }
    );
    const activeConn = {
      id: CONN,
      agentMemberId: AGENT,
      status: "active",
      authMode: "static_bearer",
      audience: HOSTED_AGENT_PORT_AUDIENCE,
      approvedChannelIds: [],
      approvedScopes: ["agent:port:connect"],
      createdAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_000_000,
    };
    const registeredConn = {
      ...activeConn,
      doorbellUrl: "https://hooks.example.com/doorbell",
      doorbellSecretMasked: "••••abcd",
    };
    let resolveRegister: ((value: unknown) => void) | null = null;
    vi.mocked(registerHostedDoorbell).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRegister = resolve;
        })
    );
    vi.mocked(listHostedConnections).mockResolvedValue({ connections: [activeConn] });
    vi.mocked(getHostedConnection).mockResolvedValue({
      connection: activeConn,
      cleanupArtifacts: [],
    });
    const onOpenChange = vi.fn();

    renderTree(
      <LocaleProvider locale={locale}>
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <SessionProvider value={SESSION}>
              <HostedAgentWizard
                open={true}
                onOpenChange={onOpenChange}
                doorbellAvailable={true}
                launch={{
                  presetId: "generic",
                  displayName: "그록봇",
                  handle: "grokbot",
                  connectionId: CONN,
                }}
              />
            </SessionProvider>
          </QueryClientProvider>
        </MemoryRouter>
      </LocaleProvider>
    );
    await waitFor(
      () => document.querySelector('[data-testid="hosted-wizard-open-doorbell"]') !== null,
      "open-doorbell button"
    );

    act(() => {
      (
        document.querySelector('[data-testid="hosted-wizard-open-doorbell"]') as HTMLElement
      ).click();
    });
    await flush();

    // URL과 sender key 입력 후 등록 제출 (응답 대기 상태 유지)
    setInputValue(
      document.querySelector('[data-testid="hosted-doorbell-url"]') as HTMLInputElement,
      "https://hooks.example.com/doorbell"
    );
    setInputValue(
      document.querySelector('[data-testid="hosted-doorbell-secret"]') as HTMLInputElement,
      "crsr_wizard_key"
    );
    act(() => {
      document
        .querySelector('[data-testid="hosted-doorbell-form"]')
        ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(registerHostedDoorbell).toHaveBeenCalledTimes(1);

    // 등록 진행 중에는 건너뛰기가 잠기고 눌러도 닫히지 않는다
    const skipBtn = document.querySelector(
      '[data-testid="hosted-doorbell-skip"]'
    ) as HTMLElement | null;
    expect(skipBtn).not.toBeNull();
    expect(skipBtn?.getAttribute("aria-disabled")).toBe("true");
    act(() => {
      skipBtn!.click();
    });
    await flush();
    expect(onOpenChange).not.toHaveBeenCalled();

    // 등록 응답이 성공하면 잠금이 풀리고 '완료' 버튼으로 바뀐다
    vi.mocked(getHostedConnection).mockResolvedValue({
      connection: registeredConn,
      cleanupArtifacts: [],
    });
    await act(async () => {
      resolveRegister?.({
        connectionId: CONN,
        url: "https://hooks.example.com/doorbell",
        secretMasked: "••••abcd",
        registeredAtMs: 1_700_000_000_500,
      });
    });
    await waitFor(
      () => document.querySelector('[data-testid="hosted-close"]') !== null,
      "wizard done button"
    );

    const doneBtn = document.querySelector('[data-testid="hosted-close"]') as HTMLElement | null;
    expect(doneBtn).not.toBeNull();
    expect(doneBtn?.textContent).toBe("완료");
    expect(doneBtn?.getAttribute("aria-disabled")).toBeNull();
    expect(document.querySelector('[data-testid="hosted-doorbell-skip"]')).toBeNull();

    act(() => {
      doneBtn!.click();
    });
    await flush();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
