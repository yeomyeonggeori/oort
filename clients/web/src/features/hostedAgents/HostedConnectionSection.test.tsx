// @vitest-environment jsdom

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RosterMember } from "@momo/core/lib/api";
import {
  TERMINAL_DONE_HEADLINE,
  TERMINAL_HEADLINE,
} from "@momo/core/features/hostedAgents/disconnect";
import {
  disconnectHostedConnection,
  getHostedConnection,
  listHostedConnections,
} from "@momo/core/features/hostedAgents/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { HostedConnectionSection } from "./HostedConnectionSection";

// =============================================================================
// R4-N4: 「완료는 서버가 정한다」는 소스 그렙이 아니라 렌더로 잰다.
// cleanup_pending 과 해제 시작 응답이 완료 헤드라인을 그리면 이 파일이 붉다.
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

const roster: RosterMember[] = [];

vi.mock("@/features/workspace/useWorkspace", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/workspace/useWorkspace")>();
  return {
    ...actual,
    useDirectory: () => ({
      directory: actual.makeDirectory(roster),
      isPending: false,
      isError: false,
      data: roster,
      refetch: () => undefined,
    }),
  };
});

const WS = "00000000-0000-7000-8000-000000000001";
const MEMBER_ID = "00000000-0000-7000-8000-000000000101";
const AGENT_ID = "019f9a01-0000-7000-8000-000000000404";
const CONNECTION_ID = "019f9a01-0000-7000-8000-0000000005c1";

function wireConnection(overrides: Record<string, unknown> = {}) {
  return {
    id: CONNECTION_ID,
    agentMemberId: AGENT_ID,
    status: "pairing_pending",
    authMode: "static_bearer",
    audience: "/v1/mcp/agent-port",
    approvedChannelIds: [],
    approvedScopes: [],
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_000,
    ...overrides,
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

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;

let ko: AppLocale;

beforeAll(async () => {
  ko = await koreanLocale();
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLElement.prototype.hasPointerCapture = () => false;
  HTMLElement.prototype.setPointerCapture = () => undefined;
  HTMLElement.prototype.releasePointerCapture = () => undefined;
});

beforeEach(() => {
  roster.splice(0, roster.length, {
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
  }, {
    id: AGENT_ID,
    workspaceId: WS,
    kind: "agent",
    status: "active",
    displayName: "김인턴",
    handle: "intern",
    role: "member",
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  });
  vi.mocked(listHostedConnections).mockReset();
  vi.mocked(getHostedConnection).mockReset();
  vi.mocked(disconnectHostedConnection).mockReset();
});

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  mountedHost?.remove();
  mountedHost = null;
});

function mountLedger(connection: ReturnType<typeof wireConnection>, listed = [connection]): HTMLElement {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  mountedHost?.remove();
  vi.mocked(listHostedConnections).mockResolvedValue({
    connections: listed,
  });
  vi.mocked(getHostedConnection).mockResolvedValue({
    connection,
    cleanupArtifacts: [],
  });
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  const host = document.createElement("div");
  document.body.append(host);
  mountedHost = host;
  mountedRoot = createRoot(host);
  const tree: ReactElement = createElement(LocaleProvider, {
    locale: ko,
    children: createElement(
      QueryClientProvider,
      { client },
      createElement(
        SessionProvider,
        { value: sessionValue() },
        createElement(HostedConnectionSection, {
          agentMemberId: AGENT_ID,
          agentLabel: "김인턴",
          title: `김인턴 · ${connection.status}`,
          connectionId: connection.id,
          offline: false,
        })
      )
    ),
  });
  act(() => mountedRoot?.render(tree));
  return host;
}

async function waitFor(
  predicate: () => boolean,
  label: string
): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > 4000) {
      throw new Error(label);
    }
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
}

describe("부를 때만 오는 비서의 상태 문장 (ADR-0162 증보 22 WK9)", () => {
  const NOW_SENTENCE = "승인한 채널에서 이 에이전트가 일할 수 있어요. 지금 응답하는지는 따로 표시돼요.";
  const told = async (liveness: unknown, expected: string) => {
    const host = mountLedger(wireConnection({ status: "active", liveness }));
    await waitFor(() => host.textContent?.includes(expected) === true, expected);
    return host.textContent ?? "";
  };

  it("신호를 보고 있는지와 마지막으로 본 때를 말한다. 그 사실이 없으면 지금 문장 그대로다", async () => {
    const wake = { state: "quiet", by: "look", lastLookAtMs: Date.now() - 3 * 3_600_000 - 1000, confirmed: true };
    expect(
      await told({ state: "quiet", wake }, "지금은 신호를 보지 않아요. 부름은 하루 동안 남아요 · 마지막으로 본 때 3시간 전")
    ).not.toContain(NOW_SENTENCE);
    expect(await told({ state: "quiet" }, NOW_SENTENCE)).not.toContain("마지막으로 본 때");
  });
});

describe("이미 연결된 에이전트의 모자란 권한 (#8068)", () => {
  const before = ["agent:port:connect", "agent:inbox:read", "messages:write"];
  const missing = (host: HTMLElement) =>
    host.querySelector('[data-testid="hosted-scopes-missing"]')?.textContent ?? null;

  it("전의 기본 권한으로 연결됐으면 무엇을 켜고 새로 연결할지 말한다", async () => {
    const host = mountLedger(wireConnection({ status: "active", approvedScopes: before }));
    await waitFor(() => missing(host) !== null, "missing scopes");
    expect(missing(host)).toContain("새로 연결해 주세요");
    expect(missing(host)).toContain("자기에게 온 글 읽기 · 답하기");
  });

  it("권한이 다 있거나 아직 연결 중이면 말하지 않는다", async () => {
    for (const connection of [
      wireConnection({
        status: "active",
        approvedScopes: [...before, "agent:jobs:read", "agent:runs:callback"],
      }),
      wireConnection({ status: "detected" }),
    ]) {
      const host = mountLedger(connection);
      await waitFor(
        () => host.querySelector('[data-landing="start"]') !== null,
        "start panel"
      );
      expect(missing(host)).toBeNull();
    }
  });
});

it("외부 연결로 들어오지 않은 에이전트는 첫 줄이 한 문장이라 마침표가 없다 (#8126 8번)", async () => {
  const host = mountLedger(wireConnection(), []);
  const absent = () => host.querySelector('[data-testid="hosted-disconnect-absent"]');
  await waitFor(() => absent() !== null, "연결 없음");
  expect(absent()!.querySelector("p, h2, h3")!.textContent).toBe("이 에이전트는 외부 연결로 들어오지 않았어요");
});

describe("완료 헤드라인은 서버 disconnected 만 그린다", () => {
  it("cleanup_pending 장부는 완료 문장을 그리지 않는다", async () => {
    const host = mountLedger(wireConnection({ status: "cleanup_pending" }));
    await waitFor(
      () =>
        host.querySelector('[data-testid="hosted-disconnect-terminal"]') !==
        null,
      "terminal"
    );
    expect(host.textContent ?? "").toContain(TERMINAL_HEADLINE);
    expect(host.textContent ?? "").not.toContain(TERMINAL_DONE_HEADLINE);
  });

  it("disconnected 장부는 서버가 정한 완료 문장을 그린다", async () => {
    const host = mountLedger(wireConnection({ status: "disconnected" }));
    await waitFor(
      () =>
        host.querySelector('[data-testid="hosted-disconnect-terminal"]') !==
        null,
      "done terminal"
    );
    expect(host.textContent ?? "").toContain(TERMINAL_DONE_HEADLINE);
  });

  it("해제 시작 응답이 cleanup_pending 이면 완료 문장이 없다", async () => {
    const current = wireConnection({ status: "active" });
    let detailHang = false;
    vi.mocked(listHostedConnections).mockImplementation(async () => ({
      connections: [current],
    }));
    vi.mocked(getHostedConnection).mockImplementation(async () => {
      if (detailHang) return new Promise(() => {});
      return {
        connection: current,
        cleanupArtifacts: [],
      };
    });
    vi.mocked(disconnectHostedConnection).mockImplementation(async () => {
      // GET 을 멈추면 writeDetail 이 실은 parseDisconnectStart 결과가 화면의 유일한
      // 상태다. 파서가 status 를 disconnected 로 다시 쓰면 완료 헤드라인이 선다.
      detailHang = true;
      return {
        connection: wireConnection({ status: "cleanup_pending" }),
        remainingRequired: 1,
        startedNow: true,
        cleanupArtifacts: [],
      };
    });
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Infinity },
        mutations: { retry: false },
      },
    });
    const host = document.createElement("div");
    document.body.append(host);
    mountedHost = host;
    mountedRoot = createRoot(host);
    act(() => {
      mountedRoot?.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(
            SessionProvider,
            { value: sessionValue() },
            createElement(HostedConnectionSection, {
              agentMemberId: AGENT_ID,
              agentLabel: "김인턴",
              title: "김인턴 · 활성",
              connectionId: CONNECTION_ID,
              offline: false,
            })
          )
        )
      );
    });
    await waitFor(
      () =>
        host.querySelector('[data-testid="hosted-disconnect-start"]') !== null,
      "start"
    );
    act(() => {
      (
        host.querySelector(
          '[data-testid="hosted-disconnect-start"]'
        ) as HTMLButtonElement
      ).click();
    });
    await waitFor(
      () =>
        host.querySelector(
          '[data-testid="hosted-disconnect-start-confirm"]'
        ) !== null,
      "confirm"
    );
    act(() => {
      (
        host.querySelector(
          '[data-testid="hosted-disconnect-start-confirm"]'
        ) as HTMLButtonElement
      ).click();
    });
    await waitFor(
      () => vi.mocked(disconnectHostedConnection).mock.calls.length > 0,
      "start called"
    );
    await waitFor(
      () => (host.textContent ?? "").includes(TERMINAL_HEADLINE),
      "cleanup headline"
    );
    expect(host.textContent ?? "").not.toContain(TERMINAL_DONE_HEADLINE);
  });
});
