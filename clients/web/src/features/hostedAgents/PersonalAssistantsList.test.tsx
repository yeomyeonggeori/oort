// @vitest-environment jsdom

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { waitFor as rtlWaitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RosterMember } from "@momo/core/lib/api";
import { fetchRoster, listChannels } from "@momo/core/lib/api";
import {
  createHostedConnection,
  getAgentInvite,
  getHostedConnection,
  listHostedConnections,
} from "@momo/core/features/hostedAgents/api";
import { fetchWorkspace } from "@momo/core/features/settings/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { AgentInviteOpenContext, type AgentInviteRequest } from "@/features/channels/useAddChannelMember";
import { PersonalAssistantsList } from "./PersonalAssistantsList";

vi.mock("@momo/core/features/hostedAgents/api", () => ({
  listHostedConnections: vi.fn(),
  getMyPersonalExternalRegistration: vi.fn(),
  personalExternalRegistrationQueryKey: (workspaceId: string, memberId: string) => ["personal-external-registration", workspaceId, memberId],
  getHostedConnection: vi.fn(),
  createHostedConnection: vi.fn(),
  createHostedOauthConnection: vi.fn(),
  getAgentInvite: vi.fn(),
  hostedOauthChecker: vi.fn(() => () => new Promise(() => undefined)),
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
    fetchRoster: vi.fn(async () => []),
    listChannels: vi.fn(async () => []),
    fetchAgentLiveness: vi.fn(async () => {
      throw new actual.ApiError(404, "not found");
    }),
  };
});

vi.mock("@/features/common/useOffline", () => ({
  useOffline: () => false,
}));

const WS = "00000000-0000-7000-8000-000000000001";
const MEMBER_ID = "00000000-0000-7000-8000-000000000101";
const AGENT_ID = "019f9a01-0000-7000-8000-000000000404";
const CONNECTION_ID = "019f9a01-0000-7000-8000-0000000005c1";
const SECRET = "momo_pair_v1.list-launch-secret";

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};

let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;

function human(): RosterMember {
  return {
    id: MEMBER_ID,
    workspaceId: WS,
    kind: "human",
    status: "active",
    displayName: "한지후",
    handle: "jihu",
    role: "owner",
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  };
}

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

async function waitFor(check: () => boolean, label: string): Promise<void> {
  await rtlWaitFor(
    () => {
      if (!check()) throw new Error(`waitFor ${label}`);
    },
    { timeout: 5000 }
  );
}

function mount(openInvite: ((request: AgentInviteRequest) => void) | null = null): HTMLElement {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  });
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
      createElement(
        AgentInviteOpenContext.Provider,
        { value: openInvite },
        createElement(MemoryRouter, null, createElement(PersonalAssistantsList))
      )
    )
  );
  act(() => {
    mountedRoot?.render(tree);
  });
  return host;
}

const q = (selector: string) => document.querySelector(selector);
const qa = (selector: string) => [...document.querySelectorAll(selector)];

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  HTMLElement.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  vi.mocked(fetchRoster).mockResolvedValue([human()]);
  vi.mocked(listChannels).mockResolvedValue([]);
  vi.mocked(listHostedConnections).mockResolvedValue({ connections: [] });
  vi.mocked(getHostedConnection).mockResolvedValue({
    connection: {
      id: CONNECTION_ID,
      agentMemberId: AGENT_ID,
      status: "pairing_pending",
      authMode: "static_bearer",
      audience: "/v1/mcp/agent-port",
      approvedChannelIds: [],
      approvedScopes: [],
      createdAtMs: 1,
      updatedAtMs: 1,
    },
    cleanupArtifacts: [],
  });
  vi.mocked(createHostedConnection).mockResolvedValue({
    connection: {
      id: CONNECTION_ID,
      agentMemberId: AGENT_ID,
      status: "pairing_pending",
      authMode: "static_bearer",
      audience: "/v1/mcp/agent-port",
      approvedChannelIds: [],
      approvedScopes: [],
      createdAtMs: 1,
      updatedAtMs: 1,
    },
    pairingCredential: SECRET,
    pairingExpiresAtMs: Date.now() + 600_000,
  });
});

afterEach(() => {
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
  mountedHost?.remove();
  mountedHost = null;
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("개인 비서 목록 (#3773)", () => {
  it("세 줄이 서고 행당 버튼은 최대 하나이며 dots·Muse는 버튼 없이 「곧」이다", async () => {
    mount();
    await waitFor(() => qa('[data-testid="assistant-row"]').length === 3, "rows");
    const rows = qa('[data-testid="assistant-row"]');
    for (const row of rows) {
      expect(row.querySelectorAll("button").length).toBeLessThanOrEqual(1);
    }
    const byId = (id: string) => rows.find((row) => row.getAttribute("data-assistant-id") === id)!;
    expect(byId("grok").querySelectorAll("button")).toHaveLength(1);
    expect(byId("grok").textContent).toContain("연결 안 됨");
    expect(byId("grok").querySelector('[data-testid="assistant-mark"]')?.getAttribute("data-brand-id")).toBe("grokbot");
    for (const id of ["dots", "muse"]) {
      expect(byId(id).querySelectorAll("button")).toHaveLength(0);
      expect(byId(id).textContent).toContain("곧");
    }
    expect(byId("muse").querySelector('[data-testid="assistant-provider"]')?.textContent).toBe("Meta");
    expect(byId("grok").querySelector('[data-testid="assistant-provider"]')).toBeNull();
    expect(byId("dots").querySelector('[data-testid="assistant-provider"]')).toBeNull();
  });

  it("그록봇 「연결」 한 번으로 이름 단계 없이 연결 프롬프트가 서고 진행 표시는 셋이다", async () => {
    mount();
    await waitFor(() => q('[data-testid="assistant-action"]') !== null, "action");
    act(() => {
      (q('[data-testid="assistant-action"]') as HTMLButtonElement).click();
    });
    await waitFor(() => q('[data-testid="hosted-prompt-copy"]') !== null, "prompt copy");
    // 이름·핸들 입력 단계를 거치지 않았다.
    expect(q('[data-testid="hosted-display-name"]')).toBeNull();
    expect(vi.mocked(createHostedConnection).mock.calls.length).toBe(1);
    // 진행 표시는 다섯이 아니라 셋.
    expect(q('[data-testid="hosted-step-rail"]')?.getAttribute("data-step-count")).toBe("4");
    expect(qa('[data-testid="hosted-step-chip"]')).toHaveLength(4);
    // 화면에는 비밀이 마스크된 미리보기만 서고, 비밀은 접힌 보조 구획에 정확히 한 번이다.
    const preview = q('[data-testid="hosted-prompt-preview"]')?.textContent ?? "";
    expect(preview).not.toContain(SECRET);
    expect(preview).toContain("/v1/mcp/agent-port");
    expect((document.body.textContent ?? "").split(SECRET).length - 1).toBe(1);
    // 주 행동(잉크 채움)은 프롬프트 복사 하나다.
    expect(q('[data-testid="hosted-prompt-copy"]')?.className).toContain("bg-primary");
    // 주 단추는 줄의 오른쪽 끝이다(ADR-0189 증보 9 규칙 2).
    expect(q('[data-testid="hosted-prompt-copy"]')?.previousElementSibling?.getAttribute("data-testid")).toBe("hosted-secret-done");
    expect(q('[data-testid="hosted-prompt-copy"]')?.nextElementSibling).toBeNull();
  });

  it("문이 열린 서버의 닷츠 줄은 「데려오기」 하나이고, 누르면 채워진 이름의 주소 연결 창이다. 목록 요청은 하나다 (#8092)", async () => {
    vi.mocked(listHostedConnections).mockResolvedValue({ connections: [], oauthAvailable: true });
    mount();
    const dots = () => q('[data-testid="assistant-row"][data-assistant-id="dots"]')!;
    await waitFor(() => dots()?.getAttribute("data-state") === "available", "door");
    expect(dots().querySelector('[data-testid="assistant-provider"]')?.textContent).toBe("ChatGPT app");
    const button = dots().querySelector("button") as HTMLButtonElement;
    expect(button.textContent).toBe("Bring over");
    expect(listHostedConnections).toHaveBeenCalledTimes(1);
    act(() => button.click());
    await waitFor(() => q('[data-testid="oauth-connect"]') !== null, "dialog");
    expect((q('[data-testid="oauth-handle"]') as HTMLInputElement).value).toBe("jihu-dots");
    expect((q('[data-testid="oauth-display-name"]') as HTMLInputElement).value).toBe("한지후's Dots");
    // 그록봇 줄은 문과 상관없다.
    expect(q('[data-assistant-id="grok"] button')?.getAttribute("data-action-kind")).toBe("connect");
  });

  it("권한이 없는 멤버에게는 행동을 내주지 않는다", async () => {
    vi.mocked(fetchRoster).mockResolvedValue([{ ...human(), role: "member" }]);
    mount();
    await waitFor(() => q('[data-testid="assistants-permission"]') !== null, "permission note");
    expect(qa('[data-testid="assistant-action"]')).toHaveLength(0);
  });

  describe("초대를 받는 서버의 뮤즈 줄 (#8092)", () => {
    const GENERAL = "00000000-0000-7000-8000-0000000002a1";
    const INVITE_ID = "019f9a01-0000-7000-8000-0000000006e1";
    const muse = () => q('[data-testid="assistant-row"][data-assistant-id="muse"]')!;
    const press = () => act(() => (muse().querySelector("button") as HTMLButtonElement).click());

    beforeEach(() => {
      vi.mocked(fetchWorkspace).mockImplementation(async () => ({
        id: WS, slug: "test", name: "테스트", updatedAtMs: 0, roleLabels: {}, welcomeAgentMemberId: null, welcomePrompt: "",
        subscriptionAgentsEnabled: false, agentInvitesEnabled: true,
      }));
      vi.mocked(listChannels).mockResolvedValue([{ id: GENERAL, workspaceId: WS, kind: "public", name: "general", muted: false, browseListed: true }]);
      vi.mocked(fetchRoster).mockResolvedValue([{ ...human(), channelIds: [GENERAL] }]);
    });

    it("「데려오기」가 그 초대 창을 내가 있는 채널로 연다. 창을 열 셸이 없으면 줄도 「곧」이다", async () => {
      const opened = vi.fn();
      mount(opened);
      await waitFor(() => muse()?.querySelector("button") != null, "muse action");
      expect(muse().querySelector("button")!.textContent).toBe("Bring over");
      expect(muse().querySelector("button")!.className).not.toContain("bg-primary");
      press();
      expect(opened).toHaveBeenCalledWith({
        launch: { mode: "new", kind: "muse", channel: { id: GENERAL, name: "general" } }, opener: muse().querySelector("button"),
      });

      act(() => mountedRoot?.unmount());
      document.body.innerHTML = "";
      mount();
      await waitFor(() => qa('[data-testid="assistant-row"]').length === 3, "rows");
      expect([muse().getAttribute("data-state"), muse().querySelector("button")]).toEqual(["soon", null]);
    });

    it("기다리는 초대는 새로 만들지 않고 읽어서 연다. 못 읽으면 그 줄이 말하고, 다시 누를 수 있다", async () => {
      vi.mocked(fetchRoster).mockResolvedValue([
        { ...human(), channelIds: [GENERAL] },
        { ...human(), id: AGENT_ID, kind: "agent", role: "member", displayName: "한지후's Muse", handle: "jihu-muse", ownerHumanId: MEMBER_ID },
      ]);
      vi.mocked(listHostedConnections).mockResolvedValue({
        connections: [{
          id: CONNECTION_ID, agentMemberId: AGENT_ID, status: "pairing_pending", authMode: "static_bearer", audience: "/v1/mcp/agent-port",
          approvedChannelIds: [], approvedScopes: [], createdAtMs: Date.now(), updatedAtMs: Date.now(), inviteId: INVITE_ID,
        }],
      });
      vi.mocked(getAgentInvite).mockResolvedValueOnce({ kind: "failed" });
      const opened = vi.fn();
      mount(opened);
      await waitFor(() => muse()?.querySelector("button")?.getAttribute("data-action-kind") === "resume", "waiting");
      press();
      await waitFor(() => muse().querySelector('[role="alert"]') !== null, "problem");
      expect(opened).not.toHaveBeenCalled();

      const invite = {
        id: INVITE_ID, connectionId: CONNECTION_ID, agentMemberId: AGENT_ID, channelId: GENERAL, status: "pending" as const,
        invitedByMemberId: MEMBER_ID, createdAtMs: Date.now(), expiresAtMs: Date.now() + 3_600_000,
      };
      vi.mocked(getAgentInvite).mockResolvedValueOnce({ kind: "ok", invite });
      press();
      await waitFor(() => opened.mock.calls.length === 1, "opened");
      expect(getAgentInvite).toHaveBeenLastCalledWith(WS, INVITE_ID);
      expect(opened.mock.calls[0]![0].launch).toEqual({ mode: "open", invite, channel: { id: GENERAL, name: "general" } });
      expect(muse().querySelector('[role="alert"]')).toBeNull();
    });
  });
});
