// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, fetchRoster, listChannels } from "@momo/core/lib/api";
import {
  confirmHostedConnection,
  createHostedConnection,
  getHostedConnection,
  listHostedConnections,
} from "@momo/core/features/hostedAgents/api";
import { HOSTED_AGENT_PORT_AUDIENCE } from "@momo/core/features/hostedAgents/model";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { HostedAgentWizard } from "./HostedAgentWizard";

// =============================================================================
// #7491 (D6): HostedAgentWizard 공용 창 부품 이관 · 실패 뒤 재시도 입력 유실 0 ·
// 긴 이름 칩 줄바꿈 · 6개 대상 파일의 고정 선/회색 안내 상자 0곳 가드.
// =============================================================================

vi.mock("@momo/core/features/hostedAgents/api", () => ({
  listHostedConnections: vi.fn(),
  getHostedConnection: vi.fn(),
  createHostedConnection: vi.fn(),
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
    fetchRoster: vi.fn(),
    listChannels: vi.fn(),
  };
});

vi.mock("@/features/common/useOffline", () => ({
  useOffline: () => false,
}));

const WS = "00000000-0000-7000-8000-000000000001";
const MEMBER_ID = "00000000-0000-7000-8000-000000000101";
const AGENT_ID = "019f9a01-0000-7000-8000-000000000404";
const CONNECTION_ID = "019f9a01-0000-7000-8000-0000000005c1";
const CHANNEL_ID = "00000000-0000-7000-8000-000000000201";

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};

let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;

function sessionValue(): SessionContextValue {
  return {
    session: {
      accessToken: "access",
      refreshToken: "refresh",
      member: {
        id: MEMBER_ID,
        workspaceId: WS,
        kind: "human",
        displayName: "한지후",
        handle: "jihu",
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

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function waitUntil(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 80; i += 1) {
    if (check()) return;
    await flush();
  }
  throw new Error(`waitUntil ${label}`);
}

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

function mountWizard(launch: Parameters<typeof HostedAgentWizard>[0]["launch"] = null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const host = document.createElement("div");
  document.body.append(host);
  mountedHost = host;
  mountedRoot = createRoot(host);
  const tree: ReactElement = createElement(
    QueryClientProvider,
    { client },
    createElement(
      SessionProvider,
      { value: sessionValue() },
      createElement(HostedAgentWizard, {
        open: true,
        onOpenChange: () => undefined,
        opener: null,
        entry: "settings",
        launch,
      })
    )
  );
  act(() => {
    mountedRoot?.render(tree);
  });
}

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  HTMLElement.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  document.body.replaceChildren();
  vi.mocked(listHostedConnections).mockReset().mockResolvedValue({ connections: [] });
  vi.mocked(getHostedConnection).mockReset();
  vi.mocked(createHostedConnection).mockReset();
  vi.mocked(confirmHostedConnection).mockReset();
  vi.mocked(fetchRoster).mockReset().mockResolvedValue([]);
  vi.mocked(listChannels).mockReset().mockResolvedValue([]);
});

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  mountedHost?.remove();
  mountedHost = null;
});

describe("HostedAgentWizard (#7491 D6)", () => {
  it("공용 창 부품(agent 타일 · X 0 · 고정 선 0 · 몸만 스크롤 감지점 2)을 쓰고, 만들기 실패 뒤 재시도해도 입력이 그대로 남는다", async () => {
    vi.mocked(createHostedConnection)
      .mockRejectedValueOnce(new ApiError(500, "temporary error", "internal"))
      .mockResolvedValueOnce({
        connection: {
          id: CONNECTION_ID,
          agentMemberId: AGENT_ID,
          status: "pairing_pending",
          authMode: "static_bearer",
          audience: HOSTED_AGENT_PORT_AUDIENCE,
          approvedChannelIds: [],
          approvedScopes: [],
          createdAtMs: 1_700_000_000_000,
          updatedAtMs: 1_700_000_000_000,
        },
        pairingCredential: "oort_pair_test_secret_1234",
        pairingExpiresAtMs: Date.now() + 15 * 60 * 1000,
      } as never);

    mountWizard();
    await waitUntil(() => byId("hosted-display-name") !== null, "identity step");

    const dialog = byId("hosted-agent-wizard")!;
    const header = dialog.querySelector("[data-dialog-header]")!;
    const body = dialog.querySelector("[data-dialog-body]")!;
    const footer = dialog.querySelector("[data-dialog-footer]")!;
    const tile = dialog.querySelector('[data-dialog-header-tile="agent"]');

    expect(tile).not.toBeNull();
    expect(tile?.className).toContain("bg-agent-soft");
    expect(tile?.className).toContain("text-agent");
    expect(dialog.querySelector("[data-dialog-close]")).toBeNull();
    expect(header.className).not.toMatch(/\bborder-b\b/);
    expect(footer.className).not.toMatch(/\bborder-t\b/);
    expect(body.querySelectorAll("[data-dialog-sentinel]")).toHaveLength(2);
    expect(body.querySelector("[data-dialog-scrollport]")?.className).toContain("overflow-y-auto");

    act(() => {
      fireEvent.change(byId("hosted-display-name")!, { target: { value: "외부 분석 봇" } });
      fireEvent.change(byId("hosted-handle")!, { target: { value: "ext-analyst" } });
    });

    act(() => {
      fireEvent.click(byId("hosted-create")!);
    });
    await waitUntil(() => byId("hosted-wizard-failure") !== null, "create failure");

    // 실패 배너에도 고정 border-b가 없고, 입력 두 칸 모두 유실 0건
    expect(byId("hosted-wizard-failure")!.className).not.toMatch(/\bborder-b\b/);
    expect((byId("hosted-display-name") as HTMLInputElement).value).toBe("외부 분석 봇");
    expect((byId("hosted-handle") as HTMLInputElement).value).toBe("ext-analyst");

    // 재시도 시 기존 입력 그대로 전송
    act(() => {
      fireEvent.click(byId("hosted-create")!);
    });
    await waitUntil(() => byId("hosted-pairing-card") !== null, "pairing step");
    expect(createHostedConnection).toHaveBeenCalledTimes(2);
    expect(createHostedConnection).toHaveBeenLastCalledWith(WS, {
      displayName: "외부 분석 봇",
      handle: "ext-analyst",
      authMode: "static_bearer",
    });
  });

  it("4단계 승인에서 긴 에이전트 이름 칩이 안전하게 줄바꿈되고, 승인 실패 뒤에도 고른 채널이 그대로 남는다", async () => {
    const longName = "아주긴이름의호스티드에이전트승인단계테스트용문자열가나다라";
    const connection = {
      id: CONNECTION_ID,
      agentMemberId: AGENT_ID,
      status: "detected" as const,
      authMode: "static_bearer" as const,
      audience: HOSTED_AGENT_PORT_AUDIENCE,
      approvedChannelIds: [],
      approvedScopes: [],
      createdAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_000_000,
    };
    vi.mocked(listHostedConnections).mockResolvedValue({ connections: [connection] });
    vi.mocked(getHostedConnection).mockResolvedValue({
      connection,
      cleanupArtifacts: [],
    } as never);
    vi.mocked(fetchRoster).mockResolvedValue([
      {
        id: AGENT_ID,
        workspaceId: WS,
        kind: "agent",
        status: "active",
        displayName: longName,
        handle: "long-hosted",
        channelCount: 1,
        channelIds: [CHANNEL_ID],
        capabilities: [],
        createdAtMs: 0,
        updatedAtMs: 0,
      },
    ]);
    vi.mocked(listChannels).mockResolvedValue([
      {
        id: CHANNEL_ID,
        workspaceId: WS,
        kind: "channel",
        name: "general",
        visibility: "public",
        memberCount: 2,
        unreadCount: 0,
        mentionCount: 0,
        createdAtMs: 0,
        updatedAtMs: 0,
      } as never,
    ]);
    vi.mocked(confirmHostedConnection).mockRejectedValueOnce(
      new ApiError(500, "retryable", "internal")
    );

    mountWizard({
      presetId: "generic",
      displayName: longName,
      handle: "long-hosted",
      connectionId: CONNECTION_ID,
    });
    await waitUntil(() => byId("hosted-channels") !== null, "approval channels");

    const chip = byId("hosted-wizard-agent-chip")!;
    expect(chip.className).toContain("[overflow-wrap:anywhere]");
    // 권한은 한 줄로 접히고, 켠 권한은 접힌 채로도 보인다(#8037).
    expect(byId("hosted-scopes-fold")).toHaveProperty("open", false);
    expect(byId("hosted-consequence")!.closest("summary")).not.toBeNull();

    const checkbox = byId("hosted-channels")!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    act(() => {
      fireEvent.click(checkbox);
    });
    expect(checkbox.checked).toBe(true);

    act(() => {
      fireEvent.click(byId("hosted-confirm")!);
    });
    await waitUntil(() => byId("hosted-wizard-failure") !== null, "confirm failure");
    expect(checkbox.checked).toBe(true);
  });
});

describe("D6 여섯 파일 정적 가드 (#7491)", () => {
  const TARGETS = [
    "../agentHub/AgentHubRoute.tsx",
    "../agentHub/CreateAgentDialog.tsx",
    "../aiHub/MyPersonalKeysSection.tsx",
    "../aiHub/PersonalKeysOperatorSection.tsx",
    "./HostedAgentWizard.tsx",
    "../routing/AgentProfileDialog.tsx",
  ];

  it("대상 6개 파일에 모달 고정 머리 선 · 발 선 · 회색 안내 상자 · 직접 alertdialog가 0곳이다", () => {
    for (const rel of TARGETS) {
      const src = readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
      expect(src, `${rel}: direct alertdialog`).not.toContain('role="alertdialog"');
      expect(src, `${rel}: gray notice box`).not.toMatch(
        /rounded-(?:md|lg)[^"\n]*bg-surface-muted|bg-surface-muted[^"\n]*rounded-(?:md|lg)/
      );
      expect(src, `${rel}: hand-built dialog header border-b`).not.toMatch(
        /<div[^>]*border-b border-line p-4/
      );
      expect(src, `${rel}: hand-built dialog footer border-t`).not.toMatch(
        /<div[^>]*border-t border-line p-4/
      );
    }
  });
});
